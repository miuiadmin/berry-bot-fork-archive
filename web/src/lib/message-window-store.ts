import { fitsTimelineBudget, readingSlice } from './timelineReading'
import { readWarmSessionPage } from './warmSessionCache'
import { holdSessionWarmup } from '@/lib/sessionPageWarmup'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'
import { sanitizeTelemetryText } from '@hapi/protocol/telemetry'
import { getLiveReasoningStreamId, getReasoningStreamId, getTextLiveStreamId, getTextStreamId, unwrapRoleWrappedRecordEnvelope } from '@hapi/protocol/messages'
import { SupersededRequestError, type ApiClient } from '@/api/client'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { reduceChatBlocks } from '@/chat/reducer'
import { buildVisibleChatBlocks, isEligibleForToolGrouping } from '@/chat/toolGroups'
import type { NormalizedMessage } from '@/chat/types'
import type { DecryptedMessage, MessageStatus, MessagesResponse } from '@/types/api'
import { isQueuedForInvocation, mergeMessages } from '@/lib/messages'
import { onStoragePressure } from '@/lib/storagePressure'
import { telemetryClient } from '@/lib/telemetryClient'
import { RECONCILE_MAX_IDS, RECONCILE_MIN_LABELLED_ROWS, markReconcilePage } from '@/api/reconcilePage'
import { cancelSessionOpenSettle, noteSessionOpenPage, noteSessionOpenSync } from '@/lib/sessionOpenTrace'
import {
    registerMessageWindowBridge,
    type StreamBaselineEvent,
    type StreamDeltaEvent,
    type StreamDeltaOutcome,
    type StreamEndEvent
} from '@/lib/windowStoreBridge'
import {
    deleteOfflineWindow,
    estimateStructuredBytes,
    getActiveOfflineCacheScope,
    isIndexedDbAvailable,
    onOfflineScopeInvalidated,
    readOfflineWindow,
    writeOfflineWindow
} from '@/lib/offlineCache'

export type MessageViewMode = 'tail' | 'history'

export type OlderLoadOutcome =
    | {
        kind: 'applied'
        historyVersion: number
        hasMore: boolean
        addedRenderableCount: number
    }
    | {
        kind: 'stopped'
        reason: 'unavailable' | 'busy' | 'invalidated' | 'epoch-reset' | 'exhausted'
    }
    | {
        kind: 'failed'
        error: Error
    }

/** Result of walking a context window forward toward the session head. */
export type NewerLoadOutcome =
    | { kind: 'loaded'; added: number }
    /** The window reached the head; tail mode is now a valid transition. */
    | { kind: 'caught-up'; added: number }
    | {
        kind: 'stopped'
        reason: 'unavailable' | 'busy' | 'invalidated' | 'epoch-reset' | 'exhausted' | 'failed'
    }

export type PageLoadError = {
    kind: 'older' | 'newer' | 'context'
    targetMessageId?: string
}

export type MessageWindowState = {
    readThroughRevision?: number
    sessionId: string
    messages: DecryptedMessage[]
    hasMore: boolean
    oldestSeq: number | null
    newestSeq: number | null
    epoch: number | null
    isSyncingTail: boolean
    /**
     * Cached re-entry in progress: the window was restored from the
     * persisted cache and the authoritative latest-page fetch is still in
     * flight. True only between activation and the first tail sync landing
     * (never during visibility tickers or reconnect resyncs), so consumers
     * can surface a "fetching latest messages" affordance over the stale
     * rows instead of silently swapping them for fresh ones.
     */
    preferLatestOnActivation: boolean
    isLoadingMore: boolean
    warning: string | null
    /**
     * Structured failure for history paging (`fetchOlderMessages`,
     * `fetchNewerMessages`, or `loadMessageContext`) so the UI can show a
     * localized notice with an explicit retry button regardless of scroll offset.
     */
    pageLoadError?: PageLoadError | null
    /**
     * The last tail sync failed: nothing has been read into the window, or
     * the rows on screen are the cache's and may be behind. It stays set while
     * the next sync runs and is cleared by one that lands. Not the warning of
     * an older-page or a search load, which is about that page alone.
     */
    loadFailed: boolean
    viewMode: MessageViewMode
    // A history window may be intentionally retained while its latest-tail
    // cursor is invalid. Consumers must treat that window as provisional
    // until the next tail reconciliation completes.
    requiresLatestReset: boolean
    // Gap-recovery pending: the next tail sync must catch up the missed
    // interval and then reconcile an authoritative latest page as an upsert.
    pendingGapRecovery: boolean
    /**
     * A search/context window stops short of the session head. True while
     * newer messages exist between the loaded window and that head, so the
     * reader can keep going forward instead of only paging backward.
     */
    hasMoreNewer: boolean
    messagesVersion: number
    historyVersion: number
    tailRevision: number
}

export const VISIBLE_WINDOW_SIZE = 400
export const HISTORY_WINDOW_SIZE = 600
export const INITIAL_PAGE_SIZE = 20
const AGENT_RUN_WINDOW_SIZE = 800
export const OLDER_LOAD_WINDOW_SIZE = 800
const PAGE_SIZE = 200
// X3-4 (v3 report): an open's catch-up starts where the cached window ended,
// so a window left far behind walks page after page before it is current —
// serial round trips that grow with the time the reader was away. Past this
// many pages the newest page itself replaces the window instead: one request,
// no hole, what a cold open would have shown.
const MAX_CATCH_UP_PAGES = 3
// A re-entry asks for the same first page as a cold open, and the tap-time
// prefetch (prefetchSessionOpenPage) relies on that.
const CACHED_REENTRY_PAGE_SIZE = INITIAL_PAGE_SIZE
// ponytail: fixed budget suggested in #2045, not field-measured; tune from load timings.
const INITIAL_CONTEXT_WAIT_MS = 500
// Gap recovery refreshes at most this many retained non-terminal tool-call
// rows through the message-context endpoint (newest first). Live calls are a
// handful; the bound keeps a pathological window from fanning out requests.
const GAP_ROW_REFRESH_LIMIT = 20
/**
 * How long one request of a tail sync may take before the sync gives up on
 * it. A page that never comes — a connection that stays open and says
 * nothing, a route that drops packets — kept the sync waiting for as long as
 * the browser did, which for a live connection is for ever: the first page's
 * skeleton went on pulsing with nothing else on screen (held 15 s on a
 * test line, and still pulsing at 14.96 s). Twenty seconds leaves room for a
 * slow first byte and bounds the wait.
 */
export const TAIL_SYNC_PAGE_TIMEOUT_MS = 20_000
export const TAIL_SYNC_PAGE_TIMEOUT_MESSAGE = 'Message page request timed out'
/**
 * A tail sync that failed while the session was open is tried again on its
 * own: this long after, doubling with each failure in a row, up to the
 * maximum. The cadence used to be the tail ticker's, a tick every 10 s
 * (measured: the first retry at 10.02 s), with nothing on screen to press.
 */
export const TAIL_SYNC_RETRY_BASE_MS = 2_000
export const TAIL_SYNC_RETRY_MAX_MS = 30_000

type MessagePosition = {
    at: number
    seq: number
}

// A large history can outgrow the byte budget long before the reader is
// finished. Keep their slice and the confirmed tail as separate intervals.
// Never serialize these rows under the live window's paging cursors.
type PinnedHistory = {
    rows: DecryptedMessage[]
    before: MessagePosition | null
    after: MessagePosition
    hasMore: boolean
}

type InternalState = MessageWindowState & {
    pinned: PinnedHistory | null
    // Only paged HTTP responses certify the upper edge of a contiguous read.
    // newestPosition* (including filtered rows) can already be ahead from SSE.
    // readingStartId belongs to this visit, never to the persisted snapshot.
    bufferedHistory: boolean
    readingStartId: string | null
    verifiedThrough: MessagePosition | null
    oldestPositionAt: number | null
    oldestPositionSeq: number | null
    newestPositionAt: number | null
    newestPositionSeq: number | null
    // Newest row actually loaded by a context jump. newestPosition* holds the
    // session head so tail sync stays correct; this is the forward-paging
    // cursor for the gap between the two.
    contextNewestAt: number | null
    contextNewestSeq: number | null
    requiresLatestReset: boolean
    // A gap resume asked for an authoritative latest page applied as an
    // upsert: rows the window holds are replaced by id, but already-loaded
    // history outside the latest page and the oldest cursor survive the
    // reconciliation.
    pendingGapRecovery: boolean
    syncGeneration: number
    olderGeneration: number
}

type PersistedMessageWindowState = {
    bufferedHistory?: boolean
    verifiedThrough?: MessagePosition | null
    messages: DecryptedMessage[]
    hasMore: boolean
    oldestPositionAt: number | null
    oldestPositionSeq: number | null
    newestPositionAt: number | null
    newestPositionSeq: number | null
    contextNewestAt: number | null
    contextNewestSeq: number | null
    epoch: number | null
    requiresLatestReset: boolean
}

type TailSyncController = {
    api: ApiClient
    running: Promise<void> | null
    trailingRequested: boolean
    runningPrefersLatest: boolean
    runningPendingRecovery: boolean
}

const states = new Map<string, InternalState>()
const sessionAccessOrder = new Map<string, true>()
const listeners = new Map<string, Set<() => void>>()
const tailSyncControllers = new Map<string, TailSyncController>()
const lastApiBySession = new Map<string, ApiClient>()

type ActiveDeltaStream = {
    streamId: string
    kind: 'text' | 'reasoning'
    seq: number
    text: string
    createdAt: number
}
const activeStreams = new Map<string, ActiveDeltaStream>()
const inFlightFullMessages = new Map<string, Promise<DecryptedMessage | null>>()

/**
 * The tail sync in flight for a session, and the paging request in flight for it (an older
 * page, a newer page, a search hit's context). Each is cut once nothing of its answer can be
 * applied any more — a newer generation spent it — instead of being left to go on reading the
 * line for as long as it likes: on a weak line a request nobody is waiting for holds the
 * connection the next request needs (Chrome lets one request for an address through at a
 * time), and it was measured going on for eight seconds next to the request that replaced it.
 *
 * What is not cut: the requests of a window nobody is watching. The reader who leaves a session
 * while its pages are out comes back to find them read and kept, which is what they would want;
 * only the reader's next tap on that session, a new open, supersedes them (`noteSessionTap`).
 */
const tailSyncRequests = new Map<string, AbortController>()
const pageLoadRequests = new Map<string, AbortController>()
// Unlike a context replacement, a before-page is safe next to an incremental
// tail read. Only a *confirmed* structural change fences both lanes.
const readerRequests = new WeakSet<AbortController>()
const olderPageRows = new WeakSet<DecryptedMessage>()

function cutTailSyncRequest(sessionId: string): void {
    const request = tailSyncRequests.get(sessionId)
    if (!request) return
    tailSyncRequests.delete(sessionId)
    request.abort(new SupersededRequestError('The tail sync was superseded'))
}

function cutPageLoadRequest(sessionId: string): void {
    const request = pageLoadRequests.get(sessionId)
    if (!request) return
    pageLoadRequests.delete(sessionId)
    request.abort(new SupersededRequestError('The page load was superseded'))
}

/** What an in-flight sync left behind once its generation is spent: its own request, and the paging request it invalidated. */
function cutSpentRequests(sessionId: string): void {
    cutTailSyncRequest(sessionId)
    cutPageLoadRequest(sessionId)
}

/**
 * A tap on `sessionId`: a new open of it. The sync a visit that is over left out — the reader
 * left the session while its page was still out — is superseded here, and the open that
 * follows starts its first page over instead of waiting on it. That request may be wedged
 * (a proxy that holds without answering) and the reader's going back and tapping again is
 * the most natural way of asking for another try; and the page the new tap prefetched is
 * already on its way, complete with rows read now rather than when the old one left.
 *
 * A session whose page is open is not touched: there the tap is on what is already being read.
 */
export function noteSessionTap(sessionId: string): void {
    if ((listeners.get(sessionId)?.size ?? 0) > 0) return
    const controller = tailSyncControllers.get(sessionId)
    const state = states.get(sessionId)
    if (!controller?.running && !tailSyncRequests.has(sessionId) && !state?.isSyncingTail && !state?.isLoadingMore) return
    cutSpentRequests(sessionId)
    tailSyncControllers.delete(sessionId)
    clearTailSyncRetry(sessionId)
    updateState(sessionId, (previous) => buildState(previous, {
        syncGeneration: previous.syncGeneration + 1,
        olderGeneration: previous.olderGeneration + 1,
        isSyncingTail: false,
        isLoadingMore: false,
        warning: null,
        pageLoadError: null,
        loadFailed: false
    }))
}
const messageWindowTargetLocks = new Set<string>()
const appliedRewindLocalIds = new Map<string, Set<string>>()
/**
 * What an open leaves for the reconcile it needs (see the first-page branch
 * of `runTailSync`). An open asks for it when its window is activated
 * (`activateMessageWindow` with `reconcileAfterFirstPage`); the first page's
 * sync then arms it for the sync right after, which is that reconcile. The
 * bare sync of the shared pagination fixtures asks for none of it and reads
 * the first page alone, as it always did.
 */
type OpenReconcile =
    /** The session page asked; the first page has not landed yet. */
    | { requested: true }
    /** The first page landed: what the reconcile needs to know. `epoch` is
     *  the one that page was read under — the newest the window has read a
     *  page under, which is not the one its other rows are labelled with once
     *  `epochChanged`. `heldIds` are the rows the window held when the open
     *  began together with the rows its first page brought: a row outside
     *  them reached the window over the event stream after the open began,
     *  later than the page the reconcile checks against was read. */
    | { requested: false; cursor: MessagePosition | null; epochChanged: boolean; epoch: number; heldIds: ReadonlySet<string> }
const openReconciles = new Map<string, OpenReconcile>()

export const MAX_RETAINED_INACTIVE_WINDOWS = 12
const NOTIFY_THROTTLE_MS = 150
export const PERSIST_THROTTLE_MS = 1_500
const STORAGE_KEY_PREFIX = 'hapi:message-window:v3:'
// Legacy v2 windows (pre-v3 persistence line) may still be on disk; reload
// pruning and capacity accounting must see them too.
const LEGACY_STORAGE_KEY_PREFIX = 'hapi:message-window:v2:'
// Cross-restart persistence: localStorage survives tab close and PWA relaunch
// so a cached re-entry paints the last tail instantly (0 network legs) while
// reconcile runs. sessionStorage keeps a same-tab fallback for environments
// where localStorage access throws (private mode).
const WINDOW_STORAGE_LRU_KEY = `${STORAGE_KEY_PREFIX}__lru__`
/**
 * Legacy localStorage window budget (kept only for one-time startup pruning /
 * storage-pressure relief of unmigrated `hapi:message-window:v3:*` entries).
 * Active window persistence uses IndexedDB (`offlineCache.ts`) with a 5 MiB
 * per-window / 40 MiB total LRU budget.
 */
const WINDOW_STORAGE_BUDGET_BYTES = 4 * 1024 * 1024
let windowStorageBudgetBytes = WINDOW_STORAGE_BUDGET_BYTES
type WindowStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
const windowStorage: WindowStorage | null = (() => {
    try {
        return typeof localStorage?.getItem === 'function' ? localStorage : null
    } catch {
        return null
    }
})()
const tabStorage: WindowStorage | null = (() => {
    try {
        return typeof sessionStorage?.getItem === 'function' ? sessionStorage : null
    } catch {
        return null
    }
})()
/** Legacy localStorage LRU ids (for migration & storage-pressure relief only). */
let lruSessionIds: string[] | null = null
function readLru(): string[] {
    if (lruSessionIds !== null) return lruSessionIds
    if (!windowStorage) return []
    try {
        const raw = windowStorage.getItem(WINDOW_STORAGE_LRU_KEY)
        const parsed = raw ? JSON.parse(raw) as unknown : null
        lruSessionIds = Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
    } catch {
        lruSessionIds = []
    }
    return lruSessionIds!
}
function writeLru(ids: string[]): void {
    lruSessionIds = ids
    if (!windowStorage) return
    try {
        if (ids.length === 0) {
            windowStorage.removeItem(WINDOW_STORAGE_LRU_KEY)
        } else {
            windowStorage.setItem(WINDOW_STORAGE_LRU_KEY, JSON.stringify(ids))
        }
    } catch {
    }
}
function forgetLru(sessionId: string): void {
    writeLru(readLru().filter((id) => id !== sessionId))
}
const pendingNotifySessionIds = new Set<string>()
const pendingPersistSessionIds = new Set<string>()
const idbPersistedBytes = new Map<string, number>()
const preloadedIdbWindows = new Map<string, PersistedMessageWindowState>()
const hydratingIdbSessionIds = new Set<string>()
const hydrationTokens = new Map<string, symbol>()
// A disk read racing a cold HTTP open can paint, but must never look like a
// concurrent SSE insert when the authoritative response eventually lands.
const coldPaint = new Map<string, { rows: DecryptedMessage[]; snapshot?: InternalState }>()
let persistenceFlushListenersInstalled = false
let legacyMigrationStarted = false
let notifyRafId: ReturnType<typeof requestAnimationFrame> | null = null
let notifyTimerId: ReturnType<typeof setTimeout> | null = null
let persistTimerId: ReturnType<typeof setTimeout> | null = null
let lastNotifyAt = 0
let nextGenerationFloor = 0
let scopeGeneration = 0

// The store is loaded lazily and owns one logical scope at a time. Invalidate
// pending writes and late HTTP/IDB callbacks before admitting a new account.
onOfflineScopeInvalidated(() => {
    scopeGeneration++
    if (persistTimerId !== null) clearTimeout(persistTimerId)
    persistTimerId = null
    pendingPersistSessionIds.clear()
    pendingNotifySessionIds.clear()
    for (const [id, state] of states) {
        nextGenerationFloor = Math.max(nextGenerationFloor, state.syncGeneration + 1, state.olderGeneration + 1)
        cutSpentRequests(id)
        clearTailSyncRetry(id)
    }
    states.clear()
    lastReadingRows.clear()
    tailSyncControllers.clear()
    lastApiBySession.clear()
    sessionAccessOrder.clear()
    openReconciles.clear()
    appliedRewindLocalIds.clear()
    messageWindowTargetLocks.clear()
    activeStreams.clear()
    inFlightFullMessages.clear()
    idbPersistedBytes.clear()
    preloadedIdbWindows.clear()
    hydratingIdbSessionIds.clear()
    hydrationTokens.clear()
    coldPaint.clear()
})

function requestNotifyFrame(): void {
    if (notifyRafId !== null) {
        return
    }
    if (typeof requestAnimationFrame === 'function') {
        notifyRafId = requestAnimationFrame(flushNotifications)
        return
    }
    notifyRafId = setTimeout(flushNotifications, 0) as unknown as ReturnType<typeof requestAnimationFrame>
}

function scheduleNotify(sessionId: string): void {
    pendingNotifySessionIds.add(sessionId)
    if (notifyRafId !== null || notifyTimerId !== null) {
        return
    }
    const remaining = NOTIFY_THROTTLE_MS - (Date.now() - lastNotifyAt)
    if (remaining <= 0) {
        requestNotifyFrame()
        return
    }
    notifyTimerId = setTimeout(() => {
        notifyTimerId = null
        requestNotifyFrame()
    }, remaining)
}

function flushNotifications(): void {
    notifyRafId = null
    lastNotifyAt = Date.now()
    const sessionIds = [...pendingNotifySessionIds]
    pendingNotifySessionIds.clear()
    for (const sessionId of sessionIds) {
        const subscribers = listeners.get(sessionId)
        if (!subscribers) continue
        for (const listener of subscribers) {
            listener()
        }
    }
}

function getStorageKey(sessionId: string): string {
    return `${STORAGE_KEY_PREFIX}${sessionId}`
}

function isSessionStorageAvailable(): boolean {
    return windowStorage !== null || tabStorage !== null
}
function readPersistedRaw(sessionId: string): string | null {
    if (windowStorage) {
        try {
            const raw = windowStorage.getItem(getStorageKey(sessionId))
            if (raw !== null) return raw
        } catch {
        }
    }
    if (tabStorage) {
        try {
            const raw = tabStorage.getItem(getStorageKey(sessionId))
            if (raw !== null) return raw
        } catch {
        }
    }
    // Legacy v2 window (pre-v3 persistence line): readable once so prune /
    // hydration can preserve it; it re-persists under v3 on the next write.
    if (tabStorage) {
        try {
            return tabStorage.getItem(`${LEGACY_STORAGE_KEY_PREFIX}${sessionId}`)
        } catch {
        }
    }
    return null
}
/** UTF-16 bytes of each persisted window: read from storage once, then kept as windows are written and dropped. */
let windowBytes: Map<string, number> | null = null

function utf16Bytes(text: string): number {
    let bytes = 0
    for (let i = 0; i < text.length; i += 1) {
        bytes += text.charCodeAt(i) < 0x100 ? 1 : 2
    }
    return bytes
}

function persistedWindowBytes(sessionId: string): number {
    if (!windowBytes) windowBytes = new Map()
    if (!windowBytes.has(sessionId)) {
        let bytes = 0
        if (windowStorage) {
            try {
                const raw = windowStorage.getItem(getStorageKey(sessionId))
                if (raw) bytes = utf16Bytes(raw)
            } catch {
                // Unreadable: it holds nothing as far as the budget is concerned.
            }
        }
        windowBytes.set(sessionId, bytes)
    }
    return windowBytes.get(sessionId) ?? 0
}

function persistedWindowTotal(exceptSessionId?: string): number {
    let total = 0
    for (const id of readLru()) {
        if (id !== exceptSessionId) total += persistedWindowBytes(id)
    }
    return total
}

/**
 * The persisted window that was opened longest ago and may be dropped, or null when there is none. Windows of
 * conversations held in memory are left alone unless told otherwise: dropping one of those only makes the
 * store write it out again on its next change.
 */
function oldestDroppableWindow(exceptSessionId: string | undefined, includeHeld: boolean): string | null {
    for (const id of readLru()) {
        if (id === exceptSessionId) continue
        if (!includeHeld && states.has(id)) continue
        return id
    }
    return null
}

/**
 * Drops the oldest legacy localStorage windows until they hold no more than the budget, and says how many went.
 * Runs once as the app starts for stores filled before IDB migration; never touches a conversation held in memory.
 */
export function enforcePersistedWindowBudget(): number {
    let dropped = 0
    while (persistedWindowTotal() > windowStorageBudgetBytes) {
        const oldest = oldestDroppableWindow(undefined, false)
        if (oldest === null) break
        removePersistedRaw(oldest)
        dropped += 1
    }
    return dropped
}

/** Test seams: a budget small enough to reach in a test, and the bookkeeping as on a fresh start. */
export function setWindowStorageBudgetBytesForTests(bytes: number | null): void {
    windowStorageBudgetBytes = bytes ?? WINDOW_STORAGE_BUDGET_BYTES
}
export function resetWindowStorageBookkeepingForTests(): void {
    if (persistTimerId !== null) clearTimeout(persistTimerId)
    persistTimerId = null
    pendingPersistSessionIds.clear()
    lruSessionIds = null
    windowBytes = null
    idbPersistedBytes.clear()
    preloadedIdbWindows.clear()
    hydratingIdbSessionIds.clear()
    hydrationTokens.clear()
    coldPaint.clear()
    legacyMigrationStarted = false
}

/** One window back, the oldest that is not held in memory, or else the oldest of all. Says whether one went. */
function giveBackOneWindow(): boolean {
    const oldest = oldestDroppableWindow(undefined, false) ?? oldestDroppableWindow(undefined, true)
    if (oldest === null) return false
    removePersistedRaw(oldest)
    return true
}

function removePersistedRaw(sessionId: string): void {
    windowBytes?.set(sessionId, 0)
    forgetLru(sessionId)
    for (const storage of [windowStorage, tabStorage]) {
        if (!storage) continue
        try {
            storage.removeItem(getStorageKey(sessionId))
        } catch {
        }
    }
}

function toNullableNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function readPosition(at: unknown, seq: unknown): MessagePosition | null {
    const positionAt = toNullableNumber(at)
    const positionSeq = toNullableNumber(seq)
    return positionAt !== null && positionSeq !== null
        ? { at: positionAt, seq: positionSeq }
        : null
}

function shouldPersistState(state: InternalState): boolean {
    return state.messages.length > 0
        || state.hasMore
        || state.epoch !== null
        || state.oldestPositionAt !== null
        || state.newestPositionAt !== null
}

/** The exact persisted payload shape — shared by the persistence writer and
 * the telemetry inventory's in-memory byte estimate so both use one source
 * for the raw.length metric. */
function buildPersistedPayload(state: InternalState): PersistedMessageWindowState {
    return {
        messages: state.messages,
        bufferedHistory: state.bufferedHistory || isReadingTimeline(state),
        verifiedThrough: state.verifiedThrough,
        hasMore: state.hasMore,
        oldestPositionAt: state.oldestPositionAt,
        oldestPositionSeq: state.oldestPositionSeq,
        newestPositionAt: state.newestPositionAt,
        newestPositionSeq: state.newestPositionSeq,
        contextNewestAt: state.contextNewestAt,
        contextNewestSeq: state.contextNewestSeq,
        epoch: state.epoch,
        requiresLatestReset: state.requiresLatestReset
    }
}

function persistState(sessionId: string, state: InternalState): void {
    try {
        if (!shouldPersistState(state)) {
            idbPersistedBytes.delete(sessionId)
            preloadedIdbWindows.delete(sessionId)
            removePersistedRaw(sessionId)
            if (isIndexedDbAvailable()) {
                void deleteOfflineWindow(getActiveOfflineCacheScope(), sessionId)
            }
            return
        }
        if (!isIndexedDbAvailable()) {
            // Safe noop fallback when IndexedDB is unavailable (e.g. test envs without IDB).
            return
        }
        const payload = buildPersistedPayload(state)
        const bytes = estimateStructuredBytes(payload)
        const scope = getActiveOfflineCacheScope()
        void writeOfflineWindow(scope, sessionId, payload, bytes).then((written) => {
            if (written && scope === getActiveOfflineCacheScope() && states.get(sessionId) === state) {
                idbPersistedBytes.set(sessionId, bytes)
            }
        })
    } catch {
    }
}

function clearPersistedState(sessionId: string): void {
    hydrationTokens.delete(sessionId)
    coldPaint.delete(sessionId)
    pendingPersistSessionIds.delete(sessionId)
    idbPersistedBytes.delete(sessionId)
    preloadedIdbWindows.delete(sessionId)
    if (pendingPersistSessionIds.size === 0 && persistTimerId !== null) {
        clearTimeout(persistTimerId)
        persistTimerId = null
    }
    if (isIndexedDbAvailable()) {
        void deleteOfflineWindow(getActiveOfflineCacheScope(), sessionId)
    }
    if (!isSessionStorageAvailable()) {
        return
    }
    removePersistedRaw(sessionId)
}

function touchSessionAccess(sessionId: string): void {
    sessionAccessOrder.delete(sessionId)
    sessionAccessOrder.set(sessionId, true)
}

function hasProtectedMessages(messages: ReadonlyArray<{
    status?: unknown
    deliveryPending?: unknown
    deliveryState?: unknown
}>): boolean {
    return messages.some((message) =>
        message.status === 'sending'
        || message.status === 'failed'
        || message.deliveryPending === true
        || message.deliveryState === 'indeterminate'
    )
}

function hasProtectedPersistedWindow(key: string): boolean {
    try {
        const raw = sessionStorage.getItem(key)
        if (!raw) {
            return false
        }
        const parsed = JSON.parse(raw) as {
            messages?: unknown
            requiresLatestReset?: unknown
        }
        if (!parsed || typeof parsed !== 'object') {
            return false
        }
        if (parsed.requiresLatestReset === true) {
            return true
        }
        return Array.isArray(parsed.messages) && hasProtectedMessages(parsed.messages)
    } catch {
        return false
    }
}

function isEvictableInactiveWindow(sessionId: string, state: InternalState): boolean {
    if ((listeners.get(sessionId)?.size ?? 0) > 0) {
        return false
    }
    if (state.isSyncingTail || state.isLoadingMore || state.requiresLatestReset || state.pendingGapRecovery) {
        return false
    }
    if (tailSyncControllers.get(sessionId)?.running) {
        return false
    }
    if (messageWindowTargetLocks.has(sessionId)) {
        return false
    }
    return !hasProtectedMessages(state.messages)
}

function pruneExcessPersistedWindows(): void {
    if (!isSessionStorageAvailable()) {
        return
    }
    try {
        if (typeof sessionStorage.length !== 'number' || typeof sessionStorage.key !== 'function') {
            return
        }
        // Count active retention baseline from legacy localStorage LRU and
        // currently held inactive in-memory windows, then add any legacy
        // unhydrated sessionStorage windows on top.
        const lruIds = readLru()
        const countedIds = new Set<string>(lruIds)
        for (const [sessionId, state] of states) {
            if ((listeners.get(sessionId)?.size ?? 0) === 0 && shouldPersistState(state)) {
                countedIds.add(sessionId)
            }
        }
        let inactiveCount = countedIds.size
        const candidateKeys: string[] = []
        for (let i = 0; i < sessionStorage.length; i += 1) {
            const key = sessionStorage.key(i)
            if (!key) {
                continue
            }
            const isLegacy = key.startsWith(LEGACY_STORAGE_KEY_PREFIX)
            if (!isLegacy && !key.startsWith(STORAGE_KEY_PREFIX)) {
                continue
            }
            if (!isLegacy) {
                continue
            }
            const id = key.slice(LEGACY_STORAGE_KEY_PREFIX.length)
            if (countedIds.has(id)) {
                continue
            }
            if ((listeners.get(id)?.size ?? 0) > 0) {
                continue
            }
            inactiveCount += 1
            if (!states.has(id)) {
                candidateKeys.push(key)
            }
        }
        let excess = inactiveCount - MAX_RETAINED_INACTIVE_WINDOWS
        if (excess <= 0 || candidateKeys.length === 0) {
            return
        }
        for (const key of candidateKeys) {
            if (excess <= 0) {
                break
            }
            if (hasProtectedPersistedWindow(key)) {
                // Protected unhydrated windows are preserved by hydrating
                // them into the in-memory store instead of deleting them
                // (they contain unconfirmed or failed messages the operator
                // may still act on).
                const id = key.startsWith(LEGACY_STORAGE_KEY_PREFIX)
                    ? key.slice(LEGACY_STORAGE_KEY_PREFIX.length)
                    : key.slice(STORAGE_KEY_PREFIX.length)
                if (!states.has(id)) {
                    hydrateState(id)
                }
                continue
            }
            sessionStorage.removeItem(key)
            excess -= 1
        }
    } catch {
    }
}

function evictExcessInactiveWindows(protectedSessionId?: string): void {
    let inactiveCount = 0
    for (const sessionId of states.keys()) {
        if ((listeners.get(sessionId)?.size ?? 0) === 0) {
            inactiveCount += 1
        }
    }
    if (inactiveCount <= MAX_RETAINED_INACTIVE_WINDOWS) {
        return
    }
    for (const candidateId of [...sessionAccessOrder.keys()]) {
        if (inactiveCount <= MAX_RETAINED_INACTIVE_WINDOWS) {
            break
        }
        if (candidateId === protectedSessionId) {
            continue
        }
        const state = states.get(candidateId)
        if (!state) {
            sessionAccessOrder.delete(candidateId)
            continue
        }
        if (!isEvictableInactiveWindow(candidateId, state)) {
            continue
        }
        nextGenerationFloor = Math.max(
            nextGenerationFloor,
            state.syncGeneration + 1,
            state.olderGeneration + 1
        )
        if (pendingPersistSessionIds.delete(candidateId)) persistState(candidateId, state)
        states.delete(candidateId)
        preloadedIdbWindows.delete(candidateId)
        lastReadingRows.delete(candidateId)
        hydrationTokens.delete(candidateId)
        coldPaint.delete(candidateId)
        cutSpentRequests(candidateId)
        tailSyncControllers.delete(candidateId)
        clearTailSyncRetry(candidateId)
        appliedRewindLocalIds.delete(candidateId)
        pendingNotifySessionIds.delete(candidateId)
        sessionAccessOrder.delete(candidateId)
        // Evicting from the in-memory RAM cache (12 windows) drops legacy
        // sessionStorage/localStorage entries, while leaving IndexedDB's own
        // 15-window / 40 MiB LRU cache intact for instant cold re-entry.
        removePersistedRaw(candidateId)
        inactiveCount -= 1
    }
    pruneExcessPersistedWindows()
}

function flushPersistedStates(): void {
    if (persistTimerId !== null) {
        clearTimeout(persistTimerId)
        persistTimerId = null
    }
    const sessionIds = [...pendingPersistSessionIds]
    pendingPersistSessionIds.clear()
    for (const sessionId of sessionIds) {
        const state = states.get(sessionId)
        if (state) persistState(sessionId, state)
    }
    pruneExcessPersistedWindows()
}

export function flushPersistedMessageWindowsNow(): void {
    flushPersistedStates()
}

function ensurePersistenceFlushListeners(): void {
    if (persistenceFlushListenersInstalled) return
    persistenceFlushListenersInstalled = true
    try {
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'hidden' && pendingPersistSessionIds.size > 0) {
                    flushPersistedStates()
                }
            })
        }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('pagehide', () => {
                if (pendingPersistSessionIds.size > 0) {
                    flushPersistedStates()
                }
            })
        }
    } catch {
        // fail-silent
    }
}

function schedulePersist(sessionId: string): void {
    if (!isIndexedDbAvailable()) {
        return
    }
    ensurePersistenceFlushListeners()
    pendingPersistSessionIds.add(sessionId)
    // Coalesce writes but guarantee a checkpoint during a long-running stream.
    if (persistTimerId === null) persistTimerId = setTimeout(flushPersistedStates, PERSIST_THROTTLE_MS)
}

/**
 * One-time background migration of legacy `hapi:message-window:v3:*` entries
 * from `localStorage` into IndexedDB (`hapi-offline-cache`), removing the old
 * localStorage keys once migrated. Safe noop when IndexedDB is unavailable.
 */
export async function migrateLegacyMessageWindowsToIdb(scope?: string): Promise<number> {
    if (!isIndexedDbAvailable() || !windowStorage) {
        return 0
    }
    const targetScope = scope ?? getActiveOfflineCacheScope()
    const generation = scopeGeneration
    let migrated = 0
    try {
        const storage = windowStorage as Storage
        if (typeof storage.length !== 'number' || typeof storage.key !== 'function') {
            return 0
        }
        const legacyKeys: string[] = []
        for (let i = 0; i < storage.length; i += 1) {
            const key = storage.key(i)
            if (key && key.startsWith(STORAGE_KEY_PREFIX)) {
                legacyKeys.push(key)
            }
        }
        for (const key of legacyKeys) {
            if (generation !== scopeGeneration) return migrated
            if (key === WINDOW_STORAGE_LRU_KEY) continue
            const sessionId = key.slice(STORAGE_KEY_PREFIX.length)
            try {
                const raw = storage.getItem(key)
                if (raw) {
                    const parsed = JSON.parse(raw) as Partial<PersistedMessageWindowState> | null
                    if (parsed && Array.isArray(parsed.messages)) {
                        const bytes = estimateStructuredBytes(parsed)
                        const written = await writeOfflineWindow(targetScope, sessionId, parsed, bytes, { seedOnly: true })
                        if (generation !== scopeGeneration) return migrated
                        if (written && targetScope === getActiveOfflineCacheScope()) {
                            idbPersistedBytes.set(sessionId, bytes)
                            preloadedIdbWindows.set(sessionId, parsed as PersistedMessageWindowState)
                            migrated += 1
                        }
                    }
                }
            } catch {
                // Corrupt legacy entry: still drop it below to reclaim localStorage quota.
            }
            try {
                storage.removeItem(key)
            } catch {
            }
        }
        if (legacyKeys.length > 0) {
            try {
                storage.removeItem(WINDOW_STORAGE_LRU_KEY)
            } catch {
            }
            lruSessionIds = []
            windowBytes = null
        }
    } catch {
        // fail-silent
    }
    return migrated
}

function scheduleLegacyMigrationOnce(): void {
    if (legacyMigrationStarted || !isIndexedDbAvailable()) return
    legacyMigrationStarted = true
    const generation = scopeGeneration
    setTimeout(() => {
        if (generation === scopeGeneration) void migrateLegacyMessageWindowsToIdb()
    }, 0)
}

function createState(sessionId: string): InternalState {
    return {
        sessionId,
        messages: [],
        hasMore: false,
        oldestSeq: null,
        newestSeq: null,
        epoch: null,
        isSyncingTail: false,
        isLoadingMore: false,
        warning: null,
        pageLoadError: null,
        loadFailed: false,
        viewMode: 'tail',
        readingStartId: null,
        bufferedHistory: false,
        pinned: null,
        verifiedThrough: null,
        messagesVersion: 0,
        historyVersion: 0,
        tailRevision: 0,
        oldestPositionAt: null,
        oldestPositionSeq: null,
        newestPositionAt: null,
        newestPositionSeq: null,
        contextNewestAt: null,
        contextNewestSeq: null,
        hasMoreNewer: false,
        requiresLatestReset: false,
        preferLatestOnActivation: false,
        pendingGapRecovery: false,
        syncGeneration: nextGenerationFloor,
        olderGeneration: nextGenerationFloor
    }
}

function hydratePayloadToState(
    sessionId: string,
    parsed: Partial<PersistedMessageWindowState> | null
): InternalState | null {
    if (!parsed || !Array.isArray(parsed.messages)) {
        return null
    }
    const restoreMessage = (message: DecryptedMessage): DecryptedMessage => {
        if (message.status !== 'sending') {
            return message
        }
        return {
            ...message,
            status: message.invokedAt === null ? 'queued' : 'sent'
        }
    }
    const oldest = readPosition(parsed.oldestPositionAt, parsed.oldestPositionSeq)
    const newest = readPosition(parsed.newestPositionAt, parsed.newestPositionSeq)
    const contextNewest = readPosition(parsed.contextNewestAt, parsed.contextNewestSeq)
    const epoch = typeof parsed.epoch === 'number' && Number.isInteger(parsed.epoch) && parsed.epoch >= 0
        ? parsed.epoch
        : null
    // Older v2 entries did not persist this bit. Treat non-empty legacy
    // windows as provisional once so a historical context cannot be
    // mistaken for the current tail after a reload.
    const requiresLatestReset = typeof parsed.requiresLatestReset === 'boolean'
        ? parsed.requiresLatestReset
        : parsed.messages.length > 0 && (newest === null || epoch === null)
    return buildState(createState(sessionId), {
        messages: mergeMessages([], parsed.messages.map(restoreMessage)),
        bufferedHistory: parsed.bufferedHistory === true,
        verifiedThrough: parsed.verifiedThrough === undefined ? newest
            : readPosition(parsed.verifiedThrough?.at, parsed.verifiedThrough?.seq),
        hasMore: parsed.hasMore === true,
        oldestPositionAt: oldest?.at ?? null,
        oldestPositionSeq: oldest?.seq ?? null,
        newestPositionAt: newest?.at ?? null,
        newestPositionSeq: newest?.seq ?? null,
        contextNewestAt: contextNewest?.at ?? null,
        contextNewestSeq: contextNewest?.seq ?? null,
        // Reading forward resumes after a reload only while the restored
        // window still stops short of the head.
        hasMoreNewer: contextNewest !== null
            && newest !== null
            && comparePosition(contextNewest, newest) < 0,
        epoch,
        requiresLatestReset
    })
}

export async function hydrateMessageWindowFromIdb(sessionId: string, scope?: string): Promise<boolean> {
    if (!isIndexedDbAvailable()) {
        return false
    }
    const targetScope = scope ?? getActiveOfflineCacheScope()
    const generation = scopeGeneration
    const token = Symbol()
    hydrationTokens.set(sessionId, token)
    try {
        const payload = await readOfflineWindow<PersistedMessageWindowState>(targetScope, sessionId)
        const warm = payload ? null : await readWarmSessionPage(targetScope, sessionId)
        if (generation !== scopeGeneration || targetScope !== getActiveOfflineCacheScope()
            || hydrationTokens.get(sessionId) !== token) return false
        const current = states.get(sessionId)
        if (current && (current.messages.length || current.epoch !== null || current.requiresLatestReset)) return false
        const hydrated = hydratePayloadToState(sessionId, payload)
        if (warm || current?.isSyncingTail || payload?.verifiedThrough === undefined) {
            // No coverage record (v1), or a new server request already in
            // flight. Paint only; never give this data a tail cursor by guess.
            const messages = warm?.messages.filter(shouldRetainWindowMessage) ?? hydrated?.messages
            if (!messages?.length || messageWindowTargetLocks.has(sessionId)) return false
            coldPaint.set(sessionId, {
                rows: messages.slice(-VISIBLE_WINDOW_SIZE),
                snapshot: payload?.verifiedThrough && hydrated ? hydrated : undefined
            })
        } else {
            if (!payload || !hydrated) return false
            preloadedIdbWindows.set(sessionId, payload)
            idbPersistedBytes.set(sessionId, estimateStructuredBytes(payload))
            states.set(sessionId, {
                ...hydrated,
                syncGeneration: current?.syncGeneration ?? hydrated.syncGeneration,
                olderGeneration: current?.olderGeneration ?? hydrated.olderGeneration
            })
        }
        notifyImmediate(sessionId)
        return true
    } finally {
        if (hydrationTokens.get(sessionId) === token) hydrationTokens.delete(sessionId)
    }
}

function hydrateState(sessionId: string): InternalState | null {
    const preloaded = preloadedIdbWindows.get(sessionId)
    if (preloaded) {
        const hydrated = hydratePayloadToState(sessionId, preloaded)
        if (hydrated) return hydrated
        preloadedIdbWindows.delete(sessionId)
    }
    if (!isSessionStorageAvailable()) {
        return null
    }
    try {
        const raw = readPersistedRaw(sessionId)
        if (!raw) {
            return null
        }
        const parsed = JSON.parse(raw) as Partial<PersistedMessageWindowState> | null
        const hydrated = hydratePayloadToState(sessionId, parsed)
        if (!hydrated) {
            clearPersistedState(sessionId)
            return null
        }
        return hydrated
    } catch {
        clearPersistedState(sessionId)
        return null
    }
}

function getState(sessionId: string): InternalState {
    touchSessionAccess(sessionId)
    const existing = states.get(sessionId)
    if (existing) {
        return existing
    }
    const hydrated = hydrateState(sessionId)
    const created = hydrated ?? createState(sessionId)
    states.set(sessionId, created)
    if (!hydrated && isIndexedDbAvailable() && !hydratingIdbSessionIds.has(sessionId)) {
        hydratingIdbSessionIds.add(sessionId)
        void hydrateMessageWindowFromIdb(sessionId).finally(() => {
            hydratingIdbSessionIds.delete(sessionId)
        })
    }
    evictExcessInactiveWindows(sessionId)
    return created
}

function notifyImmediate(sessionId: string): void {
    const subscribers = listeners.get(sessionId)
    if (!subscribers) return
    for (const listener of subscribers) {
        listener()
    }
}

function setState(sessionId: string, next: InternalState, immediate = false): void {
    touchSessionAccess(sessionId)
    const previous = states.get(sessionId)
    if (next.epoch !== null || next.messages.length || next.requiresLatestReset) coldPaint.delete(sessionId)
    if (previous?.messages !== next.messages) next = boundReadingTimeline(next)
    states.set(sessionId, next)
    if (!next.pinned && (next.messages.length <= OLDER_LOAD_WINDOW_SIZE || !isReadingTimeline(next))) lastReadingRows.delete(sessionId)
    if (previous?.isLoadingMore && !next.isLoadingMore && previous.olderGeneration !== next.olderGeneration) {
        cutPageLoadRequest(sessionId)
    }
    // A latest-reset state still contains the previous server snapshot. Do not
    // persist that stale window while the authoritative replacement is in
    // flight; a reload during the reset must not resurrect removed messages.
    if (next.requiresLatestReset) {
        pendingPersistSessionIds.delete(sessionId)
    } else if (!previous || previous.messages !== next.messages || previous.epoch !== next.epoch
        || previous.oldestPositionAt !== next.oldestPositionAt || previous.oldestPositionSeq !== next.oldestPositionSeq
        || previous.hasMore !== next.hasMore || previous.requiresLatestReset
        || (previous.verifiedThrough?.at !== next.verifiedThrough?.at)
        || (previous.verifiedThrough?.seq !== next.verifiedThrough?.seq)) {
        schedulePersist(sessionId)
    }
    if (immediate) {
        notifyImmediate(sessionId)
    } else {
        scheduleNotify(sessionId)
    }
    evictExcessInactiveWindows(sessionId)
}

function updateState(
    sessionId: string,
    updater: (previous: InternalState) => InternalState,
    immediate = false
): void {
    const previous = getState(sessionId)
    const next = updater(previous)
    if (next !== previous) {
        setState(sessionId, next, immediate)
    }
}

function deriveSeqBounds(messages: DecryptedMessage[]): { oldestSeq: number | null; newestSeq: number | null } {
    let oldestSeq: number | null = null
    let newestSeq: number | null = null
    for (const message of messages) {
        if (typeof message.seq !== 'number') continue
        oldestSeq = oldestSeq === null ? message.seq : Math.min(oldestSeq, message.seq)
        newestSeq = newestSeq === null ? message.seq : Math.max(newestSeq, message.seq)
    }
    return { oldestSeq, newestSeq }
}

function messagePosition(message: DecryptedMessage): MessagePosition | null {
    return typeof message.seq === 'number'
        ? { at: message.invokedAt ?? message.createdAt, seq: message.seq }
        : null
}

function comparePosition(left: MessagePosition, right: MessagePosition): number {
    return left.at !== right.at ? left.at - right.at : left.seq - right.seq
}

function derivePosition(
    messages: DecryptedMessage[],
    direction: 'oldest' | 'newest'
): MessagePosition | null {
    let selected: MessagePosition | null = null
    for (const message of messages) {
        const candidate = messagePosition(message)
        if (!candidate) continue
        if (!selected) {
            selected = candidate
            continue
        }
        const comparison = comparePosition(candidate, selected)
        if ((direction === 'oldest' && comparison < 0) || (direction === 'newest' && comparison > 0)) {
            selected = candidate
        }
    }
    return selected
}

// The public wire-compatible newest cursor can run ahead of server coverage.
function getObservedHead(state: InternalState): MessagePosition | null {
    return readPosition(state.newestPositionAt, state.newestPositionSeq)
}

function maxPosition(left: MessagePosition | null, right: MessagePosition | null) {
    return left && right ? (comparePosition(left, right) >= 0 ? left : right) : left ?? right
}

function buildState(
    previous: InternalState,
    updates: Partial<Pick<InternalState,
        | 'readThroughRevision'
        | 'messages'
        | 'hasMore'
        | 'epoch'
        | 'isSyncingTail'
        | 'isLoadingMore'
        | 'warning'
        | 'pageLoadError'
        | 'loadFailed'
        | 'viewMode'
        | 'readingStartId'
        | 'bufferedHistory'
        | 'pinned'
        | 'verifiedThrough'
        | 'oldestPositionAt'
        | 'oldestPositionSeq'
        | 'newestPositionAt'
        | 'newestPositionSeq'
        | 'contextNewestAt'
        | 'contextNewestSeq'
        | 'hasMoreNewer'
        | 'requiresLatestReset'
        | 'preferLatestOnActivation'
        | 'pendingGapRecovery'
        | 'syncGeneration'
        | 'olderGeneration'
        | 'historyVersion'
        | 'tailRevision'
    >>
): InternalState {
    const messages = updates.messages ?? previous.messages
    const bounds = messages === previous.messages ? previous : deriveSeqBounds(messages)
    const releaseReader = previous.pinned && (updates.pinned === null || updates.viewMode === 'tail' || updates.requiresLatestReset
        || (updates.epoch !== undefined && updates.epoch !== previous.epoch))
    const pinned = releaseReader ? null : updates.pinned === undefined ? previous.pinned : updates.pinned
    const moved = pinned !== previous.pinned || (updates.readingStartId !== undefined && updates.readingStartId !== previous.readingStartId)
        || (messages.length > OLDER_LOAD_WINDOW_SIZE && updates.viewMode === 'tail' && previous.viewMode === 'history')
    return {
        ...previous,
        ...updates,
        pinned,
        // An explicit jump to latest or a structural change retires any
        // in-flight read of the detached segment, even if its response wins.
        ...(releaseReader && previous.isLoadingMore
            ? { isLoadingMore: false, olderGeneration: previous.olderGeneration + 1 } : {}),
        messages,
        oldestSeq: bounds.oldestSeq,
        newestSeq: bounds.newestSeq,
        messagesVersion: messages === previous.messages && !moved
            ? previous.messagesVersion
            : previous.messagesVersion + 1
    }
}

function sliceForTrim<T>(
    items: T[],
    limit: number,
    mode: 'append' | 'prepend'
): { kept: T[]; dropped: T[] } {
    if (items.length <= limit) {
        return { kept: items, dropped: [] }
    }
    if (limit <= 0) {
        return { kept: [], dropped: items }
    }
    return mode === 'prepend'
        ? { kept: items.slice(0, limit), dropped: items.slice(limit) }
        : { kept: items.slice(items.length - limit), dropped: items.slice(0, items.length - limit) }
}

function isCodexAgentRunMessage(message: DecryptedMessage): boolean {
    const outer = message.content
    if (!outer || typeof outer !== 'object' || (outer as { role?: unknown }).role !== 'agent') {
        return false
    }
    const content = (outer as { content?: unknown }).content
    if (!content || typeof content !== 'object') return false
    const payload = content as { type?: unknown; data?: unknown }
    if (payload.type !== 'codex' || !payload.data || typeof payload.data !== 'object') {
        return false
    }
    const type = (payload.data as { type?: unknown }).type
    return type === 'agent-run-start' || type === 'agent-run-update' || type === 'agent-run-trace'
}

/** Return the stream compaction key for a reasoning or live text snapshot row,
 *  or null for anything else. Reasoning collapses by `getReasoningStreamId`;
 *  live text collapses by `getTextLiveStreamId` (settled text rows are already
 *  swept against live snapshots during `mergeMessages`). */
function snapshotStreamKey(message: DecryptedMessage): string | null {
    const reasoningStreamId = getReasoningStreamId(message.content)
    if (reasoningStreamId !== null) return `reasoning:${reasoningStreamId}`
    const liveTextStreamId = getTextLiveStreamId(message.content)
    if (liveTextStreamId !== null) return `live-text:${liveTextStreamId}`
    return null
}

/** Collapse reasoning streams and live text streams down to the one snapshot
 *  that still says something.
 *
 *  The CLI re-sends a growing reasoning or live text buffer under a stable
 *  stream id every few hundred milliseconds, and the timeline already folds
 *  those snapshots into a single block by that id. Spending window budget on
 *  rows that render as one block is what pushes the surrounding conversation
 *  out of reach. Messages with no matching stream id are left alone. */
function dropSupersededSnapshots(messages: DecryptedMessage[]): DecryptedMessage[] {
    const newestByStream = new Map<string, DecryptedMessage>()
    for (const message of messages) {
        const streamKey = snapshotStreamKey(message)
        if (streamKey === null) continue
        const incumbent = newestByStream.get(streamKey)
        if (!incumbent) {
            newestByStream.set(streamKey, message)
            continue
        }
        // Fall back to arrival order when either row predates seq numbering:
        // `messages` is kept in display order, so later still means newer.
        const challengerAt = messagePosition(message)
        const incumbentAt = messagePosition(incumbent)
        const newer = challengerAt && incumbentAt
            ? comparePosition(challengerAt, incumbentAt) >= 0
            : true
        if (newer) newestByStream.set(streamKey, message)
    }
    if (newestByStream.size === 0) return messages

    const survivors = new Set<string>()
    for (const message of newestByStream.values()) survivors.add(message.id)
    return messages.filter((message) =>
        snapshotStreamKey(message) === null || survivors.has(message.id))
}

/** Pick the dropped Agent/Task tool calls that spawned sidechain rows still in
 *  the window. The tracer can only attach sidechain rows to their parent card,
 *  so trimming the parent away hides every row of a long subagent run and can
 *  leave the tail showing a single message. */
const parentLinks = new WeakMap<DecryptedMessage, { parent?: string; calls: string[] }>()
function toolLinks(row: DecryptedMessage) {
    const known = parentLinks.get(row)
    if (known) return known
    const normalized = normalizeDecryptedMessage(row)
    const links = {
        parent: normalized?.isSidechain ? normalized.parentToolUseId ?? undefined : undefined,
        calls: normalized?.role === 'agent'
            ? normalized.content.flatMap(part => part.type === 'tool-call' ? [part.id] : []) : []
    }
    parentLinks.set(row, links)
    return links
}

function findDroppedSubagentParents(
    kept: DecryptedMessage[],
    dropped: DecryptedMessage[]
): DecryptedMessage[] {
    if (dropped.length === 0) return []
    const parentToolUseIds = new Set<string>()
    for (const message of kept) {
        const parent = toolLinks(message).parent
        if (parent) parentToolUseIds.add(parent)
    }
    if (parentToolUseIds.size === 0) return []
    return dropped.filter(row => toolLinks(row).calls.some(id => parentToolUseIds.has(id)))
}

function trimPreservingQueued(
    incoming: DecryptedMessage[],
    regularLimit: number,
    mode: 'append' | 'prepend'
): { kept: DecryptedMessage[]; dropped: DecryptedMessage[]; oldest: MessagePosition | null } {
    const messages = dropSupersededSnapshots(incoming)
    const queued = messages.filter(isQueuedForInvocation)
    const queuedIds = new Set(queued.map((message) => message.id))
    const nonQueued = messages.filter((message) => !queuedIds.has(message.id))
    const agentRuns = nonQueued.filter(isCodexAgentRunMessage)
    const regular = nonQueued.filter((message) => !isCodexAgentRunMessage(message))
    const regularTrim = sliceForTrim(regular, Math.max(0, regularLimit - queued.length), mode)
    const agentRunTrim = sliceForTrim(agentRuns, AGENT_RUN_WINDOW_SIZE, mode)
    const kept = mergeMessages([...regularTrim.kept, ...agentRunTrim.kept], queued)
    const parents = findDroppedSubagentParents(regularTrim.kept, regularTrim.dropped)
    const parentIds = new Set(parents.map((message) => message.id))
    return {
        kept: parents.length > 0 ? mergeMessages(kept, parents) : kept,
        dropped: [
            ...regularTrim.dropped.filter((message) => !parentIds.has(message.id)),
            ...agentRunTrim.dropped
        ],
        // Pinned parents sit outside the contiguous window; paging older must
        // resume from the window edge, not from them, or the gap is skipped.
        oldest: derivePosition(kept, 'oldest')
    }
}

function optimisticMessage(message: DecryptedMessage): boolean {
    return Boolean(message.localId && message.id === message.localId)
}

function shouldRetainWindowMessage(message: DecryptedMessage): boolean {
    return isQueuedForInvocation(message) || normalizeDecryptedMessage(message) !== null
}

function countNewRenderableMessages(
    previous: InternalState,
    incoming: DecryptedMessage[]
): number {
    const representedIds = new Set(previous.messages.map((message) => message.id))
    const representedLocalIds = new Set(
        previous.messages.flatMap((message) => message.localId ? [message.localId] : [])
    )
    let count = 0
    for (const message of incoming) {
        if (!shouldRetainWindowMessage(message)) continue
        if (representedIds.has(message.id)) continue
        if (message.localId && representedLocalIds.has(message.localId)) continue
        count += 1
        representedIds.add(message.id)
        if (message.localId) representedLocalIds.add(message.localId)
    }
    return count
}

function isReadingTimeline(state: InternalState): boolean {
    return !state.pinned && (state.viewMode === 'history' || state.bufferedHistory) && state.epoch !== null && !state.requiresLatestReset
        && state.contextNewestAt === null && !messageWindowTargetLocks.has(state.sessionId)
}

// The renderer is a view of the log. Advancing it never certifies a network
// cursor or discards the other end of the log. A search owns its own cursor.
const readingViews = new WeakMap<InternalState, MessageWindowState>()
const lastReadingRows = new Map<string, MessageWindowState>()
function visibleStart(state: InternalState) {
    return state.viewMode === 'tail'
        ? state.messages[state.messages.length - OLDER_LOAD_WINDOW_SIZE]?.id ?? null
        : state.readingStartId
}
export function getTimelineView(sessionId: string): MessageWindowState {
    const state = getState(sessionId)
    const seed = coldPaint.get(sessionId)?.rows
    if (seed && !state.messages.length && state.epoch === null && !messageWindowTargetLocks.has(sessionId)) {
        const cached = readingViews.get(state)
        if (cached?.messages === seed) return cached
        const paint = { ...state, messages: seed, preferLatestOnActivation: true, readThroughRevision: undefined }
        readingViews.set(state, paint)
        return paint
    }
    const head = getObservedHead(state)
    const provisional = head && (!state.verifiedThrough || comparePosition(head, state.verifiedThrough) > 0)
    const paged = isReadingTimeline(state) && state.messages.length > OLDER_LOAD_WINDOW_SIZE
    if (!state.pinned && !paged && !provisional) return state
    const cached = readingViews.get(state)
    if (cached) return cached
    if (state.pinned) {
        const reader = state.pinned
        const extra = state.messages.filter(row => isLocallyHeldRow(row) || isQueuedForInvocation(row))
        const rows = extra.length ? mergeMessages(reader.rows, extra) : reader.rows
        const last = lastReadingRows.get(sessionId)
        const unchanged = last && sameRows(last.messages, rows)
        const view = {
            ...state,
            ...deriveSeqBounds(rows),
            messages: unchanged ? last.messages : rows,
            messagesVersion: unchanged ? last.messagesVersion : state.messagesVersion,
            readThroughRevision: undefined,
            hasMore: reader.hasMore,
            hasMoreNewer: !head || comparePosition(reader.after, head) < 0
        }
        lastReadingRows.set(sessionId, view)
        readingViews.set(state, view)
        return view
    }
    if (!paged) {
        const unverified = { ...state, readThroughRevision: undefined }
        readingViews.set(state, unverified)
        return unverified
    }
    const slice = readingSlice(state.messages, visibleStart(state), OLDER_LOAD_WINDOW_SIZE)
    // Outstanding traffic outside the reading segment must not make React
    // normalize or render 800 unchanged rows again for every token.
    const parents = slice.start ? findDroppedSubagentParents(slice.rows, state.messages.slice(0, slice.start)) : []
    const rows = parents.length ? mergeMessages(slice.rows, parents) : slice.rows
    const last = lastReadingRows.get(sessionId)
    const unchanged = last && sameRows(last.messages, rows)
    const view = {
        ...state,
        messages: unchanged ? last.messages : rows,
        messagesVersion: unchanged ? last.messagesVersion : state.messagesVersion,
        hasMore: slice.start > 0 || state.hasMore,
        hasMoreNewer: slice.end < state.messages.length,
        readThroughRevision: provisional || slice.end < state.messages.length ? undefined : state.readThroughRevision
    }
    lastReadingRows.set(sessionId, view)
    readingViews.set(state, view)
    return view
}

// Byte eviction is not a search, reset or disconnect. Keep the visible
// interval pinned; subsequent HTTP/SSE writes and persistence still target
// the independent tail. An evicted middle is reachable from either edge.
function boundReadingTimeline(state: InternalState): InternalState {
    if (!isReadingTimeline(state) || fitsTimelineBudget(state.messages, OLDER_LOAD_WINDOW_SIZE)) return state
    const { start, end } = readingSlice(state.messages, visibleStart(state), OLDER_LOAD_WINDOW_SIZE)
    const visible = state.messages.slice(start, end).filter(row => !isQueuedForInvocation(row) && !isLocallyHeldRow(row))
    const oldest = derivePosition(visible, 'oldest')
    const newest = derivePosition(visible, 'newest')
    if (!oldest || !newest) return state
    const detach = end < state.messages.length
    const parents = start ? findDroppedSubagentParents(visible, state.messages.slice(0, start)) : []
    const pinned = detach ? {
        rows: parents.length ? mergeMessages(visible, parents) : visible,
        hasMore: state.hasMore || start > 0,
        before: start ? oldest : readPosition(state.oldestPositionAt, state.oldestPositionSeq),
        after: state.verifiedThrough && comparePosition(newest, state.verifiedThrough) > 0 ? state.verifiedThrough : newest
    } : null
    const { kept, oldest: edge } = trimPreservingQueued(state.messages, detach ? PAGE_SIZE : OLDER_LOAD_WINDOW_SIZE, 'append')
    return buildState(state, {
        messages: kept, pinned, readingStartId: null, hasMore: true,
        oldestPositionAt: edge?.at ?? null, oldestPositionSeq: edge?.seq ?? null
    })
}

// The context pager already knows how to trim the opposite edge and preserve
// an anchor. Give it only the reading segment. Its cursors must never replace
// the independently advancing live checkpoint.
function pagingWindow(state: InternalState): InternalState {
    const reader = state.pinned
    if (!reader) return state
    return {
        ...state, pinned: null, messages: reader.rows, hasMore: reader.hasMore,
        oldestPositionAt: reader.before?.at ?? null, oldestPositionSeq: reader.before?.seq ?? null,
        contextNewestAt: reader.after.at, contextNewestSeq: reader.after.seq,
        requiresLatestReset: true, hasMoreNewer: true
    }
}

function applyReadingPage(live: InternalState, page: InternalState): InternalState {
    if (!live.pinned) return page
    return buildState(live, {
        // A forward read may discover a newer head than the last tick. That
        // is a hint to catch up, not an acknowledgement of the intervening gap.
        newestPositionAt: page.newestPositionAt,
        newestPositionSeq: page.newestPositionSeq,
        pinned: {
            rows: page.messages,
            before: readPosition(page.oldestPositionAt, page.oldestPositionSeq),
            after: readPosition(page.contextNewestAt, page.contextNewestSeq) ?? live.pinned.after,
            hasMore: page.hasMore
        },
        isLoadingMore: false, historyVersion: page.historyVersion, pageLoadError: null,
        warning: live.loadFailed ? live.warning : null
    })
}

// Only join on an actual overlapping row inside the verified tail, never
// on consecutive seq numbers or the largest position delivered over SSE.
function cachedForwardPage(state: InternalState, after: MessagePosition): MessagesResponse | null {
    const through = state.verifiedThrough
    const first = readPosition(state.oldestPositionAt, state.oldestPositionSeq)
    if (!state.pinned || state.epoch === null || !through || !first
        || comparePosition(after, first) < 0 || comparePosition(after, through) >= 0) return null
    const overlap = state.pinned.rows.find(row => {
        const at = messagePosition(row)
        return at && comparePosition(after, at) === 0 && !isLocallyHeldRow(row) && !isQueuedForInvocation(row)
    })
    if (!overlap || !state.messages.some(row => row.id === overlap.id)) return null
    const messages = state.messages.filter(row => {
        const at = messagePosition(row)
        return at && !isLocallyHeldRow(row) && !isQueuedForInvocation(row)
            && comparePosition(after, at) < 0 && comparePosition(at, through) <= 0
    })
    return {
        messages,
        page: {
            epoch: state.epoch, direction: 'after', reset: false, limit: PAGE_SIZE, hasMore: false,
            nextBeforeAt: null, nextBeforeSeq: null, nextAfterAt: through.at, nextAfterSeq: through.seq,
            snapshotHeadAt: through.at, snapshotHeadSeq: through.seq
        }
    }
}

function mergeIntoWindow(
    previous: InternalState,
    incoming: DecryptedMessage[],
    options: {
        mode?: 'append' | 'prepend'
        regularLimit?: number
        advanceTailRevision?: boolean
    } = {}
): InternalState {
    const retainedIncoming = incoming.filter(shouldRetainWindowMessage)
    if (retainedIncoming.length === 0) {
        return previous
    }
    // Store retention and DOM projection are separate. Only a connected,
    // server-backed history (not a search window) can retain both directions.
    if (isReadingTimeline(previous)) {
        const messages = dropSupersededSnapshots(mergeMessages(previous.messages, retainedIncoming))
        return buildState(previous, {
            messages: sameRows(messages, previous.messages) ? previous.messages : messages,
            ...(options.advanceTailRevision ? { tailRevision: previous.tailRevision + 1 } : {})
        })
    }
    const mode = previous.pinned ? 'append' : options.mode ?? (previous.viewMode === 'history' ? 'prepend' : 'append')
    const regularLimit = previous.pinned ? PAGE_SIZE : options.regularLimit
        ?? (previous.viewMode === 'history'
            ? Math.max(HISTORY_WINDOW_SIZE, Math.min(previous.messages.length, OLDER_LOAD_WINDOW_SIZE))
            : VISIBLE_WINDOW_SIZE)
    const merged = mergeMessages(previous.messages, retainedIncoming)
    const { kept, dropped, oldest: oldestKept } = trimPreservingQueued(merged, regularLimit, mode)
    let next = buildState(previous, {
        messages: kept,
        ...(options.advanceTailRevision
            ? { tailRevision: previous.tailRevision + 1 }
            : {})
    })
    if (dropped.length === 0) {
        return next
    }
    if (mode === 'append') {
        return buildState(next, {
            hasMore: true,
            oldestPositionAt: oldestKept?.at ?? next.oldestPositionAt,
            oldestPositionSeq: oldestKept?.seq ?? next.oldestPositionSeq
        })
    }
    const forwardCursor = readPosition(previous.contextNewestAt, previous.contextNewestSeq)
    // A hit already inside the rendered window skips loadMessageContext, so it
    // has no cursor yet. Once older paging trims newer rows off such a
    // search-locked window those messages become unreachable, so seed the
    // cursor here from what is retained.
    const searchLocked = messageWindowTargetLocks.has(previous.sessionId)
    if (forwardCursor || searchLocked) {
        // A context window deliberately keeps the authoritative session head
        // in newestPosition*. Replacing it with the retained boundary (as the
        // ordinary tail case does below) would make forward reading believe it
        // had caught up with itself. Clamp the forward cursor instead, so any
        // caller that trims from the newest end — older pages and live SSE
        // alike — stays consistent.
        const contiguousNewest = derivePosition(
            kept.filter((message) => (
                !isQueuedForInvocation(message) && !optimisticMessage(message)
            )),
            'newest'
        )
        const clamped = !forwardCursor
            ? contiguousNewest
            : contiguousNewest && comparePosition(contiguousNewest, forwardCursor) < 0
                ? contiguousNewest
                : forwardCursor
        const head = readPosition(previous.newestPositionAt, previous.newestPositionSeq)
        return buildState(next, {
            requiresLatestReset: true,
            contextNewestAt: clamped?.at ?? previous.contextNewestAt,
            contextNewestSeq: clamped?.seq ?? previous.contextNewestSeq,
            hasMoreNewer: clamped !== null
                && head !== null
                && comparePosition(clamped, head) < 0
        })
    }
    const newest = derivePosition(kept, 'newest')
    next = buildState(next, {
        requiresLatestReset: true,
        newestPositionAt: newest?.at ?? null,
        newestPositionSeq: newest?.seq ?? null
    })
    return next
}

function pagePosition(at: number | null, seq: number | null): MessagePosition | null {
    return at !== null && seq !== null ? { at, seq } : null
}

/** The same row objects in the same order. */
function sameRows(left: DecryptedMessage[], right: DecryptedMessage[]): boolean {
    return left.length === right.length && left.every((message, index) => message === right[index])
}

function applyLatestResponse(
    previous: InternalState,
    response: MessagesResponse,
    options: {
        replaceServerRows: boolean
        // Hitting the network catch-up cap is not a structural reset.
        tailOnly?: boolean
        requestBaseline: Map<string, DecryptedMessage>
        trimLimit?: number
    }
): InternalState {
    const dismissedIds = new Set(
        previous.messages
            .filter((message) => message.queueDismissed)
            .map((message) => message.id)
    )
    const retainedResponseMessages = response.messages
        .filter(shouldRetainWindowMessage)
        .map((message) => (
            dismissedIds.has(message.id)
            && message.invokedAt === null
            && message.deliveryState === 'indeterminate'
                ? { ...message, queueDismissed: true }
                : message
        ))
    // A before-page that landed during a reset belongs to the former epoch,
    // not to the set of concurrent live rows we keep over a latest refresh.
    const isConcurrent = (message: DecryptedMessage) => !olderPageRows.has(message)
        && options.requestBaseline.get(message.id) !== message
    const concurrentServerRows = previous.messages.filter(message => !optimisticMessage(message) && isConcurrent(message))
    const preserved = options.replaceServerRows
        ? previous.messages.filter((message) => (
            optimisticMessage(message)
            || isConcurrent(message)
        ))
        : previous.messages
    const authoritative = mergeMessages(preserved, retainedResponseMessages)
    const incoming = mergeMessages(authoritative, concurrentServerRows)
    const preserveReading = !options.replaceServerRows && isReadingTimeline(previous)
    const { kept, dropped, oldest: oldestKept } = preserveReading
        ? { kept: dropSupersededSnapshots(incoming), dropped: [], oldest: null }
        : trimPreservingQueued(incoming, options.trimLimit ?? VISIBLE_WINDOW_SIZE, 'append')
    // A page that left every row as it was — a reconcile whose rows all match
    // the window — keeps the list it had, identity included: the thread renders
    // a new list from scratch, and there is nothing new to show.
    const messages = sameRows(kept, previous.messages) ? previous.messages : kept
    const snapshotHead = pagePosition(response.page.snapshotHeadAt, response.page.snapshotHeadSeq)
        ?? derivePosition(response.messages, 'newest')
    // A row streamed while this request was in flight is visible, not proof
    // the server page included every row up to it.
    const newest = maxPosition(snapshotHead, derivePosition(kept, 'newest'))
    const responseOldest = pagePosition(response.page.nextBeforeAt, response.page.nextBeforeSeq)
    const previousOldest = readPosition(previous.oldestPositionAt, previous.oldestPositionSeq)
    const oldest = dropped.length > 0
        ? oldestKept
        : options.replaceServerRows
            ? responseOldest
            // An upsert keeps rows older than the response page, so the
            // older-paging cursor must stay on whichever side is older
            // instead of jumping to the response page's own bound.
            : (responseOldest && previousOldest
                ? (comparePosition(responseOldest, previousOldest) <= 0 ? responseOldest : previousOldest)
                : responseOldest ?? previousOldest)
    const keepReader = options.tailOnly && previous.pinned && !response.page.reset && previous.epoch === response.page.epoch
    const replaceReader = options.replaceServerRows && !keepReader
    return buildState(previous, {
        messages,
        readThroughRevision: Math.max(previous.readThroughRevision ?? 0, response.page.readThroughRevision ?? 0,
            ...messages.map(message => message.contentRevision ?? 0)),
        hasMore: response.page.hasMore || (!options.replaceServerRows && previous.hasMore) || dropped.length > 0,
        epoch: response.page.epoch,
        verifiedThrough: snapshotHead,
        oldestPositionAt: oldest?.at ?? null,
        oldestPositionSeq: oldest?.seq ?? null,
        newestPositionAt: newest?.at ?? null,
        newestPositionSeq: newest?.seq ?? null,
        tailRevision: previous.tailRevision + 1,
        requiresLatestReset: false,
        // An authoritative latest window replaces the context entirely.
        ...(replaceReader
            ? { contextNewestAt: null, contextNewestSeq: null, hasMoreNewer: false, readingStartId: null, bufferedHistory: false, pinned: null }
            : {}),
        isLoadingMore: replaceReader ? false : previous.isLoadingMore,
        olderGeneration: replaceReader
            ? previous.olderGeneration + 1
            : previous.olderGeneration,
        warning: null
    })
}

/**
 * A row the client owns rather than the server's page: not yet sent, waiting to be sent, or in a delivery state only the client can settle.
 *
 * v-chain-cache fix: a queued row the hub has acknowledged (its own id, `id !== localId`) is the server's to
 * list or not — every latest page carries the hub's uninvoked rows out-of-band — so it is not held back here.
 * Only the client's own optimistic copy (id === localId) is.
 */
function isLocallyHeldRow(message: DecryptedMessage): boolean {
    return optimisticMessage(message)
        || message.status === 'sending'
        || message.status === 'failed'
        || message.deliveryPending === true
        || message.deliveryState === 'indeterminate'
        || message.queueDismissed === true
}

/**
 * An open found the session's epoch moved on since the window read its rows,
 * so rows may have changed in place or been removed. The newest page is in
 * hand; check the window against it row by row instead of replacing the
 * window with the first page's twenty rows:
 *
 *  - a page row the window lacks, or holds with another fingerprint, is taken
 *    from the page (the upsert below does that by id);
 *  - a window row inside the page's range that the page no longer lists is
 *    dropped, unless the client owns it or it changed while the page was in
 *    flight. The range is the page's own — at or after its oldest row — unless
 *    the page is the whole session (nothing older than it exists): then every
 *    row is in range;
 *  - rows older than a page that has older rows beyond it are left alone.
 *
 * The page comes in one of two shapes. The labelled page itself: its rows are
 * what is listed and what is taken. Or, from the transport (ApiClient.
 * getReconcilePage), the page's fingerprint list (`page.rowHashes`, every row
 * the page holds) with `messages` narrowed to the rows that differed — the
 * rows the window lacks or holds with another fingerprint are taken already,
 * the listed rows the window holds unchanged are not served, and the list is
 * what tells a row the window holds inside the range that the page no longer
 * has. Either way the page's metadata is the whole page's.
 *
 * More differing rows than a reconcile ever lists — a rewind, say — is not a
 * patch: the answer is null and the caller replaces the window with the page
 * as before. So is a page without a cursor (nothing to range by).
 */
function reconcileWindowWithPage(
    previous: InternalState,
    response: MessagesResponse,
    requestBaseline: Map<string, DecryptedMessage>,
    trimLimit: number
): InternalState | null {
    const pageOldest = pagePosition(response.page.nextBeforeAt, response.page.nextBeforeSeq)
    if (!pageOldest) return null
    const wholeSession = response.page.hasMore !== true
    const listed = new Set<string>()
    let take = 0
    if (response.page.rowHashes !== undefined) {
        for (const { id } of response.page.rowHashes) listed.add(id)
        // Bounded by the transport (RECONCILE_MAX_IDS).
        take = response.messages.length
    } else {
        const held = new Map(previous.messages.map((message) => [message.id, message]))
        for (const message of response.messages) {
            listed.add(message.id)
            if (held.get(message.id)?.rowHash !== message.rowHash) take += 1
        }
    }
    const dropped = new Set<string>()
    for (const message of previous.messages) {
        if (listed.has(message.id) || isLocallyHeldRow(message) || requestBaseline.get(message.id) !== message) continue
        const position = messagePosition(message)
        if (position && (wholeSession || comparePosition(position, pageOldest) >= 0)) dropped.add(message.id)
    }
    if (take > RECONCILE_MAX_IDS || dropped.size > RECONCILE_MAX_IDS) return null
    const retained = dropped.size === 0 ? previous : { ...previous, messages: previous.messages.filter((message) => !dropped.has(message.id)) }
    const next = applyLatestResponse(retained, response, { replaceServerRows: false, requestBaseline, trimLimit })
    if (!wholeSession) return next
    // Nothing is older than a page that is the whole session, so the window's older paging ends with it too.
    return buildState(next, {
        hasMore: false,
        oldestPositionAt: pageOldest.at,
        oldestPositionSeq: pageOldest.seq
    })
}

/** What the reconcile step is to do with the newest page it asked for: apply it, or — when it came as a list the window has too many rows inside its range to drop — ask for the page itself. */
type ReconcileOutcome = InternalState | 'page'

/**
 * The reconcile's newest page, applied to the window. The transport hint
 * (`markReconcilePage`) may have had the transport answer with the page's
 * fingerprint list and the rows that differ; `firstPageFoundEpochMoved` is
 * the open's first page having found the session's epoch moved on.
 *
 *  - a reset verdict is authoritative: it replaces the window;
 *  - a list read under another epoch than the window's rows were is that
 *    page's range as the hub holds it now: the window is checked against it
 *    (`reconcileWindowWithPage`); when too many of its rows inside the range
 *    are no longer listed to drop, the answer is 'page' and the caller asks
 *    for the page itself, which replaces the window as before;
 *  - a page, after a first page that found the epoch moved: checked by id;
 *    too different, and it replaces the window;
 *  - any other page is upserted, or replaces the window when its epoch is not
 *    the window's.
 */
function applyReconcileResponse(
    previous: InternalState,
    response: MessagesResponse,
    requestBaseline: Map<string, DecryptedMessage>,
    trimLimit: number,
    firstPageFoundEpochMoved: boolean
): ReconcileOutcome {
    if (!response.page.reset && response.page.rowHashes !== undefined && response.page.epoch !== previous.epoch) {
        return reconcileWindowWithPage(previous, response, requestBaseline, trimLimit) ?? 'page'
    }
    if (!response.page.reset && firstPageFoundEpochMoved) {
        const verified = reconcileWindowWithPage(previous, response, requestBaseline, trimLimit)
        if (verified) return verified
    }
    return applyLatestResponse(previous, response, {
        replaceServerRows: response.page.reset
            || (previous.epoch !== null && response.page.epoch !== previous.epoch),
        requestBaseline,
        trimLimit
    })
}

/** One run of a tail sync: the generation its commits are made under, and the request it may cut. */
type TailSyncRun = { generation: number; cut: AbortController }

function beginTailSync(sessionId: string): TailSyncRun {
    const page = pageLoadRequests.get(sessionId)
    const state = getState(sessionId)
    const keepReader = page && readerRequests.has(page) && state.epoch !== null
        && !state.requiresLatestReset && !state.preferLatestOnActivation
    let generation = 0
    updateState(sessionId, (previous) => {
        generation = previous.syncGeneration + 1
        return buildState(previous, {
            syncGeneration: generation,
            olderGeneration: keepReader ? previous.olderGeneration : previous.olderGeneration + 1,
            isSyncingTail: true,
            isLoadingMore: keepReader ? previous.isLoadingMore : false,
            warning: null
        })
    })
    // Open timeline (developer mode): a sync is in flight, so the open is not settled.
    cancelSessionOpenSettle(sessionId)
    cutTailSyncRequest(sessionId)
    if (!keepReader) cutPageLoadRequest(sessionId)
    const cut = new AbortController()
    tailSyncRequests.set(sessionId, cut)
    return { generation, cut }
}

function isCurrentTailSync(sessionId: string, generation: number): boolean {
    return getState(sessionId).syncGeneration === generation
}

function finishTailSync(sessionId: string, generation: number, warning: string | null): void {
    let applied = false
    let warningWasNull = false
    updateState(sessionId, (previous) => {
        if (previous.syncGeneration !== generation) {
            return previous
        }
        applied = true
        warningWasNull = previous.warning === null
        return buildState(previous, { isSyncingTail: false, warning, loadFailed: warning !== null })
    })
    if (!applied) {
        return
    }
    if (warning !== null) {
        scheduleTailSyncRetry(sessionId)
    } else {
        clearTailSyncRetry(sessionId)
    }
    // Open timeline (developer mode): this sync is done. The open settles only
    // when the sync left the window tail-current.
    const settledState = getState(sessionId)
    noteSessionOpenSync(
        sessionId,
        !settledState.isSyncingTail
            && !settledState.pendingGapRecovery
            && !settledState.preferLatestOnActivation
            && settledState.warning === null,
        settledState.messages.length
    )
    // Observation only (load_incomplete, diag): a warning appearing where
    // there was none is the single funnel for every tail-sync failure — the
    // upstream message can embed a response body, so it must pass the shared
    // sanitize net. A successful settle over an EMPTY window is surfaced as
    // the empty-window signal (analysis separates genuinely-new sessions).
    try {
        if (warning) {
            if (warningWasNull) {
                telemetryClient.capture('diag', 'load_incomplete', {
                    signal: 'tail-warning',
                    warningText: sanitizeTelemetryText(warning)
                }, { sessionId, severity: 'warn' })
            }
        } else if (getState(sessionId).messages.length === 0) {
            telemetryClient.capture('diag', 'load_incomplete', {
                signal: 'empty-window'
            }, { sessionId })
        }
    } catch {
        // fail-silent: telemetry must never break the store
    }
}

type TailSyncRetry = {
    timer: ReturnType<typeof setTimeout> | null
    /** Syncs failed in a row, this one included. */
    failures: number
}
const tailSyncRetries = new Map<string, TailSyncRetry>()

function clearTailSyncRetry(sessionId: string): void {
    const retry = tailSyncRetries.get(sessionId)
    if (!retry) return
    if (retry.timer !== null) clearTimeout(retry.timer)
    tailSyncRetries.delete(sessionId)
}

/**
 * A tail sync failed while the session's page was open (`useMessages`
 * subscribes to the window): sync again on its own, after
 * `TAIL_SYNC_RETRY_BASE_MS` doubled for each of these retries in a row that
 * failed too. A sync that lands clears it. The tail ticker and the resync on
 * coming back to the page or regaining the network go on as before; this only
 * closes the first seconds, when the reader is looking at a conversation that
 * did not load.
 *
 * A sync something else asked for — the event stream's handshake connecting
 * while the page is open — and that fails does not push a waiting retry back:
 * each of those used to count, and three of them in a second took the next
 * attempt from two seconds out to eight (measured: the retry at 9.26 s).
 *
 * A window nobody is watching is not retried: there is no one waiting, and a
 * sync of a session the reader left would only use the line. Nor is one whose
 * page is hidden — that page's own resync when it is shown is the retry.
 */
function scheduleTailSyncRetry(sessionId: string): void {
    const controller = tailSyncControllers.get(sessionId)
    if (!controller || messageWindowTargetLocks.has(sessionId)) return
    if ((listeners.get(sessionId)?.size ?? 0) === 0) {
        clearTailSyncRetry(sessionId)
        return
    }
    const waiting = tailSyncRetries.get(sessionId)
    if (waiting?.timer) return
    const failures = (waiting?.failures ?? 0) + 1
    clearTailSyncRetry(sessionId)
    const retry: TailSyncRetry = { timer: null, failures }
    tailSyncRetries.set(sessionId, retry)
    retry.timer = setTimeout(() => {
        // The count outlives the timer: the sync it starts may fail too, and that failure is the next in a row.
        retry.timer = null
        const state = states.get(sessionId)
        if (!state || !state.loadFailed || state.isSyncingTail) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        void syncTailMessages(controller.api, sessionId)
    }, Math.min(TAIL_SYNC_RETRY_BASE_MS * 2 ** (failures - 1), TAIL_SYNC_RETRY_MAX_MS))
}

/**
 * One request of a tail sync, given up on when it takes longer than
 * `TAIL_SYNC_PAGE_TIMEOUT_MS`. The request is aborted and the sync fails like
 * one whose request was refused.
 *
 * It is cut as well when the sync it belongs to is superseded while it is out
 * (`supersededBy`): that abort ends the request, and the sync finds its
 * generation spent when it gets to look — it is not a failure of the load.
 * A page that was prefetched on the tap is cut the same way (`ApiClient`
 * cuts it with this signal).
 */
async function requestTailSyncPage<T>(supersededBy: AbortSignal, start: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (supersededBy.aborted) throw supersededBy.reason
    const controller = new AbortController()
    let rejectSuperseded: ((reason?: unknown) => void) | null = null
    const superseded = new Promise<never>((_resolve, reject) => {
        rejectSuperseded = reject
    })
    const cut = () => {
        controller.abort(supersededBy.reason)
        rejectSuperseded?.(supersededBy.reason)
    }
    supersededBy.addEventListener('abort', cut, { once: true })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
            const error = new Error(TAIL_SYNC_PAGE_TIMEOUT_MESSAGE)
            controller.abort(error)
            reject(error)
        }, TAIL_SYNC_PAGE_TIMEOUT_MS)
    })
    try {
        return await Promise.race([start(controller.signal), timeout, superseded])
    } finally {
        clearTimeout(timer)
        supersededBy.removeEventListener('abort', cut)
    }
}

/** A cached tool-call row that can still be enriched in place: its payload is
 *  a live `tool-call` whose merged status has not reached a terminal tier.
 *  Terminal rows are done; unknown or missing status reads as pending. */
function isNonTerminalToolCallRow(message: DecryptedMessage): boolean {
    const record = unwrapRoleWrappedRecordEnvelope(message.content)
    if (record?.role !== 'agent') return false
    const content = record.content
    if (!content || typeof content !== 'object') return false
    const payload = content as { type?: unknown; data?: unknown }
    if (payload.type !== AGENT_MESSAGE_PAYLOAD_TYPE || !payload.data || typeof payload.data !== 'object') {
        return false
    }
    const data = payload.data as { type?: unknown; status?: unknown }
    if (data.type !== 'tool-call') return false
    return data.status !== 'completed' && data.status !== 'failed'
}

function isToolOnlyPage(messages: DecryptedMessage[]): boolean {
    const normalized: NormalizedMessage[] = []
    for (const message of messages) {
        // Queued prompts render above the composer, not in the thread.
        if (!shouldRetainWindowMessage(message) || isQueuedForInvocation(message)) continue
        const next = normalizeDecryptedMessage(message)
        if (next) normalized.push(next)
    }
    const { blocks } = reduceChatBlocks(normalized, null)
    return buildVisibleChatBlocks(blocks, { hasMoreMessages: true }).every((block) => (
        block.kind === 'tool-group'
        || (block.kind === 'tool-call' && isEligibleForToolGrouping(block))
    ))
}

// A cold tail page made only of tool activity renders as one collapsed card.
// Fetch one older page before first paint so the preceding conversation is
// visible. The request is gated on the tool-only tail (so it only fires when
// the context is actually needed) and waits for the sync's deadline like every
// other page: past it the tail page shows as it is, rather than nothing at all
// for as long as the request is out. A failure or epoch change falls back to
// the tail page, same as the primary latest fetch.
async function fetchInitialContextPage(
    api: ApiClient,
    sessionId: string,
    latest: MessagesResponse,
    supersededBy: AbortSignal
): Promise<MessagesResponse | null> {
    const before = pagePosition(latest.page.nextBeforeAt, latest.page.nextBeforeSeq)
    if (!latest.page.hasMore || !before || !isToolOnlyPage(latest.messages)) {
        return null
    }
    // The request is cut at the same deadline as every page of the sync: a
    // context page that never comes must not hold the tail page back with it.
    const context = await requestTailSyncPage(supersededBy, (signal) => api.getMessages(sessionId, {
        beforeAt: before.at,
        beforeSeq: before.seq,
        limit: PAGE_SIZE
    }, signal)).catch(() => null)
    if (context) noteSessionOpenPage(sessionId, 'context', context.messages.length)
    return context && context.page.epoch === latest.page.epoch ? context : null
}

async function runTailSync(api: ApiClient, sessionId: string): Promise<void> {
    const { generation, cut } = beginTailSync(sessionId)
    const supersededBy = cut.signal
    const releaseWarmup = holdSessionWarmup(api)
    try {
        const initial = getState(sessionId)
        const initialCursor = initial.verifiedThrough
        const preferLatestOnActivation = initial.preferLatestOnActivation
        const pendingGapRecovery = initial.pendingGapRecovery
        const canIncrement = initialCursor !== null
            && initial.epoch !== null
            && !initial.requiresLatestReset
            // A pending gap recovery must run its cursor catch-up even when a
            // cached activation asked for a direct latest page: the activation
            // shortcut fetches only the newest rows and leaves the interval
            // between the cached tail and the page unreachable below the
            // advanced newest cursor.
            && (!preferLatestOnActivation || pendingGapRecovery)

        if (canIncrement && preferLatestOnActivation) {
            // The recovery's catch-up + latest-page reconciliation subsumes
            // the cached-activation refresh. Defer the activation shortcut for
            // this run: left set, it would force-break the catch-up loop after
            // its first chunk.
            updateState(sessionId, (previous) => {
                if (previous.syncGeneration !== generation) return previous
                return buildState(previous, { preferLatestOnActivation: false })
            })
        }

        if (!canIncrement) {
            const requestBaseline = new Map(getState(sessionId).messages.map((message) => [message.id, message]))
            // Cold windows and cached re-entry prioritize the newest usable
            // messages for first paint. Structural resets and cursor-backed
            // non-activation synchronization use the full page so their
            // authoritative replacement remains unchanged.
            const isColdWindow = !initial.requiresLatestReset
                && !preferLatestOnActivation
                && initialCursor === null
            const latestPageSize = initial.requiresLatestReset || pendingGapRecovery
                ? PAGE_SIZE
                : preferLatestOnActivation
                    ? CACHED_REENTRY_PAGE_SIZE
                    : isColdWindow
                        ? INITIAL_PAGE_SIZE
                        : PAGE_SIZE
            // The hub widens a short latest page whose rows are all tool
            // activity to the full page (see ApiClient.getMessages), so the
            // tool-only guard below usually needs no second, serial request.
            const response = await requestTailSyncPage(supersededBy, (signal) => api.getMessages(sessionId, { limit: latestPageSize }, signal))
            if (!isCurrentTailSync(sessionId, generation)) return
            noteSessionOpenPage(sessionId, 'latest', response.messages.length)
            // The tool-only guard runs for every first-paint shape: a cached
            // re-entry whose freshly fetched latest page is all tool activity
            // (busy subagent turns) would otherwise replace the visible
            // conversation with a tool-only window and paint a blank thread.
            // fetchInitialContextPage itself gates on hasMore + tool-only, so
            // ordinary pages pay no extra request.
            const context = await fetchInitialContextPage(api, sessionId, response, supersededBy)
            if (!isCurrentTailSync(sessionId, generation)) return
            // This page opens the session — a cold window, or a cached one
            // re-entered whose activation asked for the reconcile — rather than
            // answering a structural reset or a server reset verdict, which are
            // authoritative as they are. An open is not current yet: a cursor
            // cannot tell that a row the window holds changed in place. The
            // reconcile that can runs as the next sync, requested on this run's
            // way out; it used to wait for the session's event stream to
            // connect and hand over a gap.
            const intent = openReconciles.get(sessionId)?.requested === true
            openReconciles.delete(sessionId)
            const replaced = initial.requiresLatestReset || response.page.reset === true
            const armReconcile = intent && !replaced && !pendingGapRecovery
            // The page was read under another epoch than the window's rows:
            // rows may have been removed. The window is kept and the reconcile
            // checks it against the page by id (reconcileWindowWithPage).
            const epochChanged = armReconcile
                && initial.epoch !== null
                && response.page.epoch !== initial.epoch
            // The rows the window held when the open began (the cached window
            // on a re-entry), joined below by the rows its first page brought.
            const heldIds = new Set(initial.messages.map((message) => message.id))
            let holeAhead = false
            updateState(sessionId, (previous) => {
                if (previous.syncGeneration !== generation) return previous
                // Cached re-entry keeps the loaded history: swap-in of the
                // fresh tail used to shrink a rich persisted window (~a full
                // context page) to the newest 20 rows, so a single upward
                // flick hit the top of a tiny window and triggered a giant
                // older-page prepend (the perceived "jumped to the very top /
                // flung into distant history" loop). Upsert the fresh tail
                // over the cached rows instead; when the fresh page does not
                // reach back into the cached window, arm gap recovery so the
                // next sync walks the interval.
                // Gap recovery reconciles by id so already-loaded history
                // outside the latest page survives; only a structural
                // reset or a server reset verdict may replace rows.
                // When IDB finishes after the cold GET started, the seed was
                // paint-only. Reattach a *confirmed* disk history only if the
                // live page overlaps its verified interval in the same epoch.
                // A disjoint preview, warm seed or stale epoch never qualifies.
                const disk = coldPaint.get(sessionId)?.snapshot
                if (disk?.verifiedThrough && disk.epoch === response.page.epoch && !disk.requiresLatestReset
                    && !previous.messages.length && !replaced && response.page.hasMore) {
                    const edge = disk.verifiedThrough
                    const head = pagePosition(response.page.snapshotHeadAt, response.page.snapshotHeadSeq)
                    const ids = new Set(disk.messages.map(row => row.id))
                    if (head && comparePosition(edge, head) <= 0 && response.messages.some(row => {
                        const pos = messagePosition(row)
                        return pos && !isQueuedForInvocation(row) && comparePosition(pos, edge) <= 0 && ids.has(row.id)
                    })) {
                        previous = buildState(previous, {
                            messages: disk.messages, epoch: disk.epoch, verifiedThrough: edge, bufferedHistory: true,
                            oldestPositionAt: disk.oldestPositionAt, oldestPositionSeq: disk.oldestPositionSeq,
                            hasMore: disk.hasMore
                        })
                        for (const row of disk.messages) requestBaseline.set(row.id, row)
                    }
                }
                const cachedIds = heldIds
                const overlapsCached = response.messages.some((message) => cachedIds.has(message.id))
                let next = applyLatestResponse(previous, response, {
                    // An open that found the epoch moved keeps its rows and
                    // has them checked against the page by id instead; every
                    // other page under another epoch still replaces them.
                    replaceServerRows: replaced
                        || (!armReconcile && initial.epoch !== null && response.page.epoch !== initial.epoch),
                    requestBaseline
                })
                // First paint may be far ahead of the cached rows. Preserve
                // the checkpoint even if the next request fails before page 1.
                if (preferLatestOnActivation && !replaced && previous.epoch === response.page.epoch
                    && initialCursor && next.hasMore && (!overlapsCached || armReconcile)) {
                    next = buildState(next, { verifiedThrough: initialCursor })
                }
                if (epochChanged) {
                    // Stays labelled with the epoch its rows were read under
                    // until the reconcile has checked them: a sync that finds
                    // it so still asks with that epoch, and the hub's reset
                    // verdict replaces the window rather than trusting it.
                    next = buildState(next, { epoch: initial.epoch })
                }
                if (!armReconcile) {
                    if (!context) {
                        // Without the request the page's sync ends here. When
                        // the fresh tail does not reach back into the cached
                        // window, arm gap recovery so the next sync walks the
                        // interval instead of leaving a silent hole.
                        holeAhead = preferLatestOnActivation && !pendingGapRecovery && !overlapsCached && next.hasMore
                        return buildState(next, {
                            preferLatestOnActivation: false,
                            pendingGapRecovery: holeAhead
                        })
                    }
                    return buildState(mergeIntoWindow(next, context.messages, { mode: 'prepend' }), {
                        preferLatestOnActivation: false,
                        pendingGapRecovery: false,
                        hasMore: context.page.hasMore,
                        oldestPositionAt: context.page.nextBeforeAt,
                        oldestPositionSeq: context.page.nextBeforeSeq
                    })
                }
                if (!context) {
                    holeAhead = preferLatestOnActivation && !overlapsCached && next.hasMore
                    return buildState(next, { preferLatestOnActivation: false, pendingGapRecovery: true })
                }
                return buildState(mergeIntoWindow(next, context.messages, { mode: 'prepend' }), {
                    preferLatestOnActivation: false,
                    pendingGapRecovery: true,
                    hasMore: context.page.hasMore,
                    oldestPositionAt: context.page.nextBeforeAt,
                    oldestPositionSeq: context.page.nextBeforeSeq
                })
            })
            if (armReconcile) {
                for (const message of response.messages) heldIds.add(message.id)
                openReconciles.set(sessionId, { requested: false, cursor: initialCursor, epochChanged, epoch: response.page.epoch, heldIds })
                const controller = tailSyncControllers.get(sessionId)
                if (controller) controller.trailingRequested = true
            }
            if (holeAhead) {
                // Observation only (load_incomplete): the fresh tail does not
                // reach the cached window — a hole will be walked on the next
                // sync.
                try {
                    telemetryClient.capture('diag', 'load_incomplete', {
                        signal: 'gap-recovery'
                    }, { sessionId, severity: 'info' })
                } catch {
                    // fail-silent
                }
            }
            finishTailSync(sessionId, generation, null)
            return
        }

        // What the open's first page left for this sync, when this sync is the
        // reconcile it armed (an activation's request still waiting for its
        // first page is not that, and does not carry over).
        const leftBehind = openReconciles.get(sessionId) ?? null
        openReconciles.delete(sessionId)
        const openReconcile = leftBehind && !leftBehind.requested ? leftBehind : null
        // Where the catch-up starts: where the window ended before its first
        // page was applied when the open recorded it, so rows the first page
        // (the newest twenty) does not reach are walked too; the window's
        // newest cursor otherwise.
        const recoveryCursor = openReconcile?.cursor ?? initialCursor
        let after = recoveryCursor
        let until: MessagePosition | null = null
        let catchUpReset = false
        // The catch-up was still behind after MAX_CATCH_UP_PAGES pages (X3-4):
        // the window is replaced by the newest page below.
        let catchUpOverflow = false
        let catchUpPages = 0
        // Nothing to catch up when the open's first page found the session's
        // head exactly where the cached window ended: the hub answers a
        // catch-up from there with an empty page, and the page below is read
        // later anyway. Nor when the epoch moved: that page carries every row
        // the window lacks. Nor on a cold window, which ended nowhere when
        // the open began: the first page is all it holds, and the page below
        // is read right after it — a catch-up from no cursor was a round
        // trip for an empty page on every cold open.
        const observedHead = getObservedHead(initial)
        const skipCatchUp = openReconcile !== null
            && (openReconcile.epochChanged
                || openReconcile.cursor === null
                || (openReconcile.cursor !== null
                    && observedHead !== null
                    && comparePosition(openReconcile.cursor, observedHead) === 0))
        while (!skipCatchUp) {
            const requestBaseline = new Map(getState(sessionId).messages.map((message) => [message.id, message]))
            const response = await requestTailSyncPage(supersededBy, (signal) => api.getMessages(sessionId, {
                afterAt: after.at,
                afterSeq: after.seq,
                untilAt: until?.at ?? null,
                untilSeq: until?.seq ?? null,
                epoch: initial.epoch,
                limit: PAGE_SIZE
            }, signal))
            noteSessionOpenPage(sessionId, 'catch-up', response.messages.length)
            if (!isCurrentTailSync(sessionId, generation)) return

            if (!response.page.reset && response.page.direction === 'after' && response.page.epoch !== initial.epoch) {
                throw new Error('Message tail epoch changed without a reset')
            }
            if (response.page.reset || response.page.direction === 'latest') {
                updateState(sessionId, (previous) => {
                    if (previous.syncGeneration !== generation) return previous
                    return applyLatestResponse(previous, response, {
                        replaceServerRows: true,
                        requestBaseline
                    })
                })
                catchUpReset = true
                break
            }

            const nextAfter = pagePosition(response.page.nextAfterAt, response.page.nextAfterSeq)
            const snapshotHead = pagePosition(response.page.snapshotHeadAt, response.page.snapshotHeadSeq)
            if (response.page.hasMore && (!nextAfter || comparePosition(nextAfter, after) <= 0)) {
                throw new Error('Message tail cursor did not advance')
            }
            if (until === null) until = snapshotHead
            if (nextAfter && (comparePosition(nextAfter, after) < 0 || (until && comparePosition(nextAfter, until) > 0))) {
                throw new Error('Message tail cursor outside snapshot')
            }

            updateState(sessionId, (previous) => {
                if (previous.syncGeneration !== generation) return previous
                const held = response.messages.length ? new Map(previous.messages.map(row => [row.id, row])) : null
                // A live update for the same row may have beaten an old page.
                const fresh = response.messages.filter(row => !held?.has(row.id) || held.get(row.id) === requestBaseline.get(row.id))
                const merged = mergeIntoWindow(previous, fresh, {
                    advanceTailRevision: true
                })
                if (merged.requiresLatestReset) {
                    return buildState(merged, {
                        epoch: response.page.epoch,
                        warning: null
                    })
                }
                const newest = maxPosition(nextAfter, getObservedHead(merged))
                return buildState(merged, {
                    verifiedThrough: nextAfter ?? after,
                    readThroughRevision: Math.max(merged.readThroughRevision ?? 0, response.page.readThroughRevision ?? 0,
                        ...merged.messages.map(message => message.contentRevision ?? 0)),
                    epoch: response.page.epoch,
                    newestPositionAt: newest?.at ?? null,
                    newestPositionSeq: newest?.seq ?? null,
                    warning: null
                })
            })

            const current = getState(sessionId)
            if (
                current.requiresLatestReset
                || current.preferLatestOnActivation
                || !response.page.hasMore
                || !nextAfter
            ) {
                break
            }
            catchUpPages += 1
            if (catchUpPages >= MAX_CATCH_UP_PAGES && !isReadingTimeline(current) && !current.isLoadingMore) {
                // Still behind, and the next page would be the fourth: the rows
                // between what was caught up and the first page would be a
                // hole nothing else walks. The newest page replaces the window.
                catchUpOverflow = true
                break
            }
            // Long history reads yield without replacing the reader's rows.
            if (catchUpPages % MAX_CATCH_UP_PAGES === 0) {
                await new Promise<void>(resolve => setTimeout(resolve, 0))
                if (!isCurrentTailSync(sessionId, generation)) return
            }
            after = nextAfter
        }

        if (catchUpOverflow) {
            // X3-4: the catch-up stopped at its page cap with the window still
            // behind. The newest page is read once more and replaces the window
            // whole, as a reset verdict would: the rows the catch-up brought are
            // dropped with the rest, so the window is exactly the page — no hole
            // between the old tail and the first page — and the reconcile the
            // open armed has nothing left to check.
            const requestBaseline = new Map(getState(sessionId).messages.map((message) => [message.id, message]))
            const response = await requestTailSyncPage(supersededBy, (signal) => api.getMessages(sessionId, { limit: PAGE_SIZE }, signal))
            if (!isCurrentTailSync(sessionId, generation)) return
            noteSessionOpenPage(sessionId, 'latest', response.messages.length)
            updateState(sessionId, (previous) => {
                if (previous.syncGeneration !== generation) return previous
                const next = applyLatestResponse(previous, response, {
                    tailOnly: true,
                    replaceServerRows: true,
                    requestBaseline
                })
                return buildState(next, {
                    pendingGapRecovery: false,
                    preferLatestOnActivation: false
                })
            })
            finishTailSync(sessionId, generation, null)
            return
        }

        if (pendingGapRecovery) {
            if (catchUpReset) {
                // A reset verdict already replaced the window authoritatively
                // under the server's epoch; there is nothing left to refresh.
                updateState(sessionId, (previous) => {
                    if (previous.syncGeneration !== generation) return previous
                    return buildState(previous, {
                        pendingGapRecovery: false,
                        preferLatestOnActivation: false
                    })
                })
            } else if (getState(sessionId).requiresLatestReset) {
                // The catch-up overflowed the window's history budget:
                // history-mode trimming dropped the newer caught-up rows and
                // marked the window for a reset. Reconciling the latest page
                // on top would strand the rows between the reset-marked
                // window and the page — unreachable from either cursor — so
                // leave the reset requirement and the recovery flags intact:
                // the next sync's authoritative replacement closes the hole
                // and consumes the flags.
            } else {
                // The cursor phase caught the window up without error. Only
                // now may the recovery advance to the latest page: reconciling
                // after a failed catch-up would strand the rows between the
                // cached tail and the page below the advanced newest cursor.
                // On a catch-up failure the catch above skips this block, the
                // original cursor and the flag survive, and the next sync
                // retries the whole recovery.
                const requestBaseline = new Map(getState(sessionId).messages.map((message) => [message.id, message]))
                // The open found the epoch moved on, and the reconcile checks
                // the window against a page the hub read on the tap (the list
                // prefetched next to the first page) or reads now. A row that
                // reached the window after the open began — over the event
                // stream, while the first page was in flight — is later than
                // that page and is not named by it: an answer settling just
                // then, shown the moment it arrived. Left out of the baseline
                // it reads as a row that changed while the request was out,
                // and is kept rather than dropped as a removal the page cannot
                // show.
                const checkedIds = openReconcile?.epochChanged === true ? openReconcile.heldIds : null
                const reconcileBaseline = checkedIds
                    ? new Map([...requestBaseline].filter(([id]) => checkedIds.has(id)))
                    : requestBaseline
                const windowEpoch = getState(sessionId).epoch ?? 0
                // Transport hint (web only): this page is the reconcile, not a
                // replacement, and here is what the window holds. A client that
                // knows nothing about it answers the plain page.
                markReconcilePage(sessionId, {
                    epoch: windowEpoch,
                    rows: new Map(getState(sessionId).messages.map((message) => [message.id, message.rowHash])),
                    // The open's first page was read under another epoch than
                    // the window's rows are labelled with (it stays labelled so
                    // until checked): the list the transport reads must be from
                    // that page's time or later.
                    ...(openReconcile && openReconcile.epoch !== windowEpoch ? { seenEpoch: openReconcile.epoch } : {})
                })
                // Applies the reconcile's page; true when the page came as the
                // list under a moved epoch and more rows inside its range would
                // have to be dropped than a patch drops: the page itself is
                // wanted then.
                const applyReconcilePage = (response: MessagesResponse): boolean => {
                    let wantsPage = false
                    updateState(sessionId, (previous) => {
                        if (previous.syncGeneration !== generation) return previous
                        const trimLimit = Math.min(OLDER_LOAD_WINDOW_SIZE, Math.max(VISIBLE_WINDOW_SIZE, previous.messages.length))
                        // The open found the epoch moved: the page is checked
                        // against the window row by row rather than replacing it.
                        // Too different, and the window is replaced as before.
                        const next = applyReconcileResponse(
                            previous,
                            response,
                            reconcileBaseline,
                            trimLimit,
                            openReconcile?.epochChanged === true
                        )
                        if (next === 'page') {
                            wantsPage = true
                            return previous
                        }
                        // The activation flag is consumed here — the upsert
                        // subsumed its refresh — but the recovery stays pending
                        // until the row sweep below succeeds, so a failed context
                        // request retries on the next sync instead of leaving the
                        // enriched cached call stale with no retry path.
                        return buildState(next, { preferLatestOnActivation: false })
                    })
                    return wantsPage
                }
                let response = await requestTailSyncPage(supersededBy, (signal) => api.getMessages(sessionId, { limit: PAGE_SIZE }, signal))
                if (!isCurrentTailSync(sessionId, generation)) return
                noteSessionOpenPage(sessionId, 'latest', response.messages.length)
                // The open found the epoch moved, so the catch-up was skipped:
                // the page it checks against carries every row the window lacks
                // — as long as the window's tail when the open began is inside
                // the page's range. When that tail is older than the page's
                // oldest row and the session has older rows beyond it, the rows
                // between are neither in the window nor in the page, and no
                // later sync walks them (the catch-up starts at the newest
                // cursor): a silent hole. The page then replaces the window, as
                // it does when too different to patch.
                const rangeStart = pagePosition(response.page.nextBeforeAt, response.page.nextBeforeSeq)
                const holeBeforePage = openReconcile?.epochChanged === true
                    && response.page.reset !== true
                    && response.page.hasMore === true
                    && rangeStart !== null
                    && recoveryCursor !== null
                    && comparePosition(recoveryCursor, rangeStart) < 0
                if (holeBeforePage) {
                    if (response.page.rowHashes !== undefined) {
                        // The list names the page's rows and carries only the
                        // ones that differ: the page itself is wanted.
                        response = await requestTailSyncPage(supersededBy, (signal) => api.getMessages(sessionId, { limit: PAGE_SIZE }, signal))
                        if (!isCurrentTailSync(sessionId, generation)) return
                        noteSessionOpenPage(sessionId, 'latest', response.messages.length)
                    }
                    updateState(sessionId, (previous) => {
                        if (previous.syncGeneration !== generation) return previous
                        const next = applyLatestResponse(previous, response, {
                            replaceServerRows: true,
                            requestBaseline
                        })
                        return buildState(next, { preferLatestOnActivation: false })
                    })
                } else if (applyReconcilePage(response)) {
                    response = await requestTailSyncPage(supersededBy, (signal) => api.getMessages(sessionId, { limit: PAGE_SIZE }, signal))
                    if (!isCurrentTailSync(sessionId, generation)) return
                    noteSessionOpenPage(sessionId, 'latest', response.messages.length)
                    applyReconcilePage(response)
                }

                // A tool-call row the client cached before the gap can be
                // enriched in place afterwards; when more than a latest page of
                // newer rows followed, neither the catch-up (newer rows only)
                // nor the page reaches it, and the cached card keeps its stale
                // input/status. Refresh those retained non-terminal rows by id
                // through the existing message-context endpoint: bounded,
                // newest first, best-effort, and skipped for rows the catch-up
                // already delivered fresh (at or after the recovery cursor).
                const pageOldest = pagePosition(response.page.nextBeforeAt, response.page.nextBeforeSeq)
                if (pageOldest) {
                    const refreshCandidates = getState(sessionId).messages
                        .filter((message) => {
                            const position = messagePosition(message)
                            if (!position || comparePosition(position, pageOldest) >= 0) return false
                            if (recoveryCursor && comparePosition(position, recoveryCursor) > 0) return false
                            return isNonTerminalToolCallRow(message)
                        })
                        .sort((left, right) => comparePosition(
                            messagePosition(right) as MessagePosition,
                            messagePosition(left) as MessagePosition
                        ))
                        .slice(0, GAP_ROW_REFRESH_LIMIT)
                    for (const candidate of refreshCandidates) {
                        // A failed refresh propagates to runTailSync's catch and
                        // surfaces the usual warning; the row stays as is and
                        // the recovery stays pending, so the next sync —
                        // ordinary or recovery — retries the whole sweep.
                        const context = await requestTailSyncPage(supersededBy, (signal) => api.getMessageContext(sessionId, candidate.id, { signal }))
                        if (!isCurrentTailSync(sessionId, generation)) return
                        const refreshed = context?.messages.find((message) => message.id === candidate.id)
                        if (!refreshed) {
                            // The row is no longer reachable through the
                            // context endpoint: leave it as is and finish the
                            // run's bookkeeping — an early return here would
                            // leave the window marked syncing.
                            finishTailSync(sessionId, generation, 'Failed to refresh a merged tool call')
                            return
                        }
                        if (context!.page.epoch !== getState(sessionId).epoch) {
                            // The refresh answered under a different epoch:
                            // server rows may have been deleted since the
                            // page was fetched. Mark the window for the
                            // authoritative replacement instead of
                            // reconciling against a stale snapshot, and
                            // finish the run's bookkeeping.
                            updateState(sessionId, (previous) => {
                                if (previous.syncGeneration !== generation) return previous
                                return buildState(previous, { requiresLatestReset: true })
                            })
                            finishTailSync(sessionId, generation, 'Failed to refresh a merged tool call')
                            return
                        }
                        updateState(sessionId, (previous) => {
                            if (previous.syncGeneration !== generation) return previous
                            return buildState(previous, { messages: mergeMessages(previous.messages, [refreshed]) })
                        })
                    }
                }

                // The catch-up, the upsert, and every row refresh succeeded:
                // only now is the recovery complete.
                updateState(sessionId, (previous) => {
                    if (previous.syncGeneration !== generation) return previous
                    return buildState(previous, { pendingGapRecovery: false })
                })
            }
        }

        finishTailSync(sessionId, generation, null)
    } catch (error) {
        if (!isCurrentTailSync(sessionId, generation)) return
        finishTailSync(
            sessionId,
            generation,
            error instanceof Error ? error.message : 'Failed to synchronize messages'
        )
    } finally {
        releaseWarmup()
        if (tailSyncRequests.get(sessionId) === cut) {
            tailSyncRequests.delete(sessionId)
        }
    }
}

function startTailSync(sessionId: string, controller: TailSyncController): Promise<void> {
    const runningPrefersLatest = getState(sessionId).preferLatestOnActivation
    const runningPendingRecovery = getState(sessionId).pendingGapRecovery
    const running = runTailSync(controller.api, sessionId)
    controller.running = running
    controller.runningPrefersLatest = runningPrefersLatest
    controller.runningPendingRecovery = runningPendingRecovery
    const finish = () => {
        if (tailSyncControllers.get(sessionId) !== controller || controller.running !== running) {
            return
        }
        controller.running = null
        controller.runningPrefersLatest = false
        controller.runningPendingRecovery = false
        if (!controller.trailingRequested) {
            return
        }
        controller.trailingRequested = false
        startTailSync(sessionId, controller)
    }
    void running.then(finish, finish)
    return running
}

async function waitForTailSyncDrain(
    sessionId: string,
    controller: TailSyncController,
    observed: Promise<void>
): Promise<void> {
    await observed
    if (tailSyncControllers.get(sessionId) !== controller) {
        return
    }
    const current = controller.running
    if (current && current !== observed) {
        await waitForTailSyncDrain(sessionId, controller, current)
    }
}

function enterTailMode(previous: InternalState): InternalState {
    if (isReadingTimeline(previous) && previous.verifiedThrough) {
        // Only the projection moves to the end. Reversing direction can reuse
        // the same rows; an ordinary tail tick must not compact them away.
        return buildState(previous, { viewMode: 'tail', bufferedHistory: true, readingStartId: null })
    }
    const { kept, dropped, oldest: oldestKept } = trimPreservingQueued(previous.messages, VISIBLE_WINDOW_SIZE, 'append')
    const forceLatest = previous.requiresLatestReset
    const oldest = dropped.length > 0
        ? oldestKept
        : readPosition(previous.oldestPositionAt, previous.oldestPositionSeq)
    return buildState(previous, {
        messages: kept,
        hasMore: previous.hasMore || dropped.length > 0,
        viewMode: 'tail',
        readingStartId: null,
        epoch: forceLatest ? null : previous.epoch,
        oldestPositionAt: oldest?.at ?? null,
        oldestPositionSeq: oldest?.seq ?? null,
        bufferedHistory: false,
        verifiedThrough: forceLatest ? null : previous.verifiedThrough,
        newestPositionAt: forceLatest ? null : previous.newestPositionAt,
        newestPositionSeq: forceLatest ? null : previous.newestPositionSeq,
        // The context window is being left behind; its forward cursor must not
        // outlive it, or a later hit that is already inside the latest window
        // would page from the old historical position and splice disconnected
        // messages in ahead of the tail.
        contextNewestAt: null,
        contextNewestSeq: null,
        hasMoreNewer: false
    })
}

/**
 * What the load of a window's messages looks like to the reader. Three things
 * the thread used to draw alike — a conversation still loading, one that
 * failed to load, and one that is empty — are told apart here:
 *
 *   loading      nothing has been read into the window yet and its first page
 *                is out, or about to be asked for
 *   retrying     the last sync failed and another is running
 *   reconciling  rows are on screen and the open's reconcile, or the recovery
 *                after a gap, is reading the rest
 *   failed       the last sync failed: nothing was read, or the rows on
 *                screen are the cache's and may be behind
 *   empty        the hub answered and the conversation has no messages
 *   ready
 *
 * A sync the tail ticker asked for while the window is current is no load of
 * the reader's: it reads `ready`.
 */
export type MessageWindowLoadStatus =
    | 'loading'
    | 'retrying'
    | 'reconciling'
    | 'failed'
    | 'empty'
    | 'ready'

export function getMessageWindowLoadStatus(state: MessageWindowState): MessageWindowLoadStatus {
    if (state.loadFailed) return state.isSyncingTail ? 'retrying' : 'failed'
    if (state.isSyncingTail) {
        // Nothing to draw and nothing read: the first page is what is waited for. Nothing to draw
        // and a page read: the conversation is empty, whatever else the sync is still reading.
        if (state.messages.length === 0) return state.epoch === null ? 'loading' : 'empty'
        return state.pendingGapRecovery || state.preferLatestOnActivation ? 'reconciling' : 'ready'
    }
    // Nothing was ever read and nothing failed: the first sync has not started yet.
    if (state.epoch === null && state.messages.length === 0) return 'loading'
    if (state.epoch !== null && state.messages.length === 0) return 'empty'
    return 'ready'
}

/**
 * The reader asked for the conversation to be loaded again (the Retry of a
 * failed load). The sync starts at once — one still running is joined by a
 * sync right after it — and the retries that follow a failure of this one
 * start their count over.
 */
export function retryTailSyncMessages(api: ApiClient, sessionId: string): Promise<void> {
    clearTailSyncRetry(sessionId)
    return syncTailMessages(api, sessionId, { ensureAfterCurrent: true })
}

/**
 * Whether `activateMessageWindow` would keep the rows this window holds and
 * mark them as the preferred tail (the "cached tail first frame" condition),
 * evaluated on the state as it is now — before activation has run. Pure read:
 * does not hydrate, create or touch access order.
 */
export function willPreferLatestOnActivation(sessionId: string): boolean {
    const state = states.get(sessionId)
    if (!state || state.requiresLatestReset) {
        return false
    }
    return state.messages.length > 0
        && state.epoch !== null
        && state.verifiedThrough !== null
}

export function activateMessageWindow(
    sessionId: string,
    options: {
        /**
         * The open reconciles by itself: once the first page of this
         * activation's sync has landed, the newest page (or the fingerprint
         * list and the rows that differ) is reconciled right after it, as the
         * next sync. The session page asks for this. Without it the first
         * page's sync ends there, and a reconcile comes only from a
         * connection that reports a gap.
         */
        reconcileAfterFirstPage?: boolean
    } = {}
): void {
    if (messageWindowTargetLocks.has(sessionId)) {
        return
    }
    if (options.reconcileAfterFirstPage) {
        openReconciles.set(sessionId, { requested: true })
    }
    let requestedLatest = false
    let invalidatedRunning = false
    // Set when this activation only flips `preferLatestOnActivation` and leaves
    // the rendered rows exactly as they are (the ordinary cached re-entry).
    let rowsUnchanged = false
    const updater = (previous: InternalState): InternalState => {
        const { kept } = trimPreservingQueued(previous.messages, VISIBLE_WINDOW_SIZE, 'append')
        const forceLatest = previous.requiresLatestReset
        const hasUsableCursor = previous.verifiedThrough !== null
            && previous.epoch !== null
            && !forceLatest
        const preferLatestOnActivation = hasUsableCursor && kept.length > 0
        requestedLatest = preferLatestOnActivation && !previous.preferLatestOnActivation
        const invalidateRunningSync = requestedLatest && previous.isSyncingTail
        invalidatedRunning = invalidateRunningSync
        const activationUpdates = preferLatestOnActivation
            ? {
                preferLatestOnActivation: true,
                ...(invalidateRunningSync
                    ? {
                        syncGeneration: previous.syncGeneration + 1,
                        olderGeneration: previous.olderGeneration + 1
                    }
                    : {})
            }
            : {}
        // A persisted cursor may be many pages behind after another client
        // has added messages. Fetch the current tail first on re-entry;
        // `runTailSync` will reconcile the response through the same
        // optimistic/concurrent-row preservation path as a reset response.
        if (
            previous.viewMode === 'tail'
            && kept.length === previous.messages.length
            && !forceLatest
        ) {
            rowsUnchanged = true
            return preferLatestOnActivation
                ? buildState(previous, activationUpdates)
                : previous
        }
        const next = enterTailMode(previous)
        return preferLatestOnActivation
            ? buildState(next, activationUpdates)
            : next
    }
    const previous = getState(sessionId)
    const next = updater(previous)
    if (next !== previous) {
        // Research prototype C (perf/exp-render-firstframe): when the rows are
        // untouched, publish through the normal throttle instead of notifying
        // synchronously. This runs from a layout effect of the session page's
        // mounting commit, and a synchronous notification re-rendered the whole
        // thread a second time before the first frame although the rows did
        // not change — only `preferLatestOnActivation` did. `useMessages`
        // derives the first-frame-at-bottom signal from
        // `willPreferLatestOnActivation` instead, so the mounting commit still
        // lands at the bottom.
        // Measured caveat (README §2.2): this alone does not remove that
        // re-render. React 19 re-checks useSyncExternalStore snapshots in the
        // passive phase (this write is seen there), and the row tooltips and
        // the SessionChat mount effects schedule synchronous updates of their
        // own. It is kept because it is one trigger fewer and the publication
        // timing is no longer tied to the commit. An activation that does
        // change the window (retained history window, over-long window trimmed
        // back to the tail) keeps the immediate publication.
        setState(sessionId, next, !rowsUnchanged)
    }
    if (requestedLatest) {
        const controller = tailSyncControllers.get(sessionId)
        if (controller?.running) {
            controller.trailingRequested = true
        }
    }
    if (invalidatedRunning) {
        // The sync generation moved: cut the superseded request now so the
        // trailing re-entry sync starts at once instead of waiting behind it.
        cutSpentRequests(sessionId)
    }
}

export function syncTailMessages(
    api: ApiClient,
    sessionId: string,
    options: { ensureAfterCurrent?: boolean } = {}
): Promise<void> {
    lastApiBySession.set(sessionId, api)
    const reading = states.get(sessionId)
    if (messageWindowTargetLocks.has(sessionId) || (reading?.viewMode === 'history'
        && reading.requiresLatestReset && reading.contextNewestAt !== null)) {
        return Promise.resolve()
    }
    let controller = tailSyncControllers.get(sessionId)
    if (!controller) {
        controller = {
            api,
            running: null,
            trailingRequested: false,
            runningPrefersLatest: false,
            runningPendingRecovery: false
        }
        tailSyncControllers.set(sessionId, controller)
    }
    controller.api = api
    if (!controller.running) {
        return startTailSync(sessionId, controller)
    }
    const state = getState(sessionId)
    if (state.preferLatestOnActivation || state.pendingGapRecovery) {
        // A running sync snapshotted its mode at start; a newly requested
        // latest reconciliation (cached re-entry or gap recovery) must not
        // let that older run commit a plain cursor merge or a full
        // replacement over it.
        if (controller.runningPrefersLatest && !state.pendingGapRecovery) {
            return controller.running
        }
        if (controller.runningPendingRecovery && state.pendingGapRecovery) {
            return controller.running
        }
        controller.trailingRequested = false
        return startTailSync(sessionId, controller)
    }
    const observed = controller.running
    if (!options.ensureAfterCurrent) {
        return observed
    }
    controller.trailingRequested = true
    return waitForTailSyncDrain(sessionId, controller, observed)
}

/**
 * One gap-recovery step for a session message window.
 *
 * A resumed-with-gap connection (`resume: 'gap'`) cannot prove continuity,
 * and in-place row updates (merged tool-call ticks) keep the row's original
 * cursor position, so a plain cursor sync re-delivers new rows but never the
 * merged content of rows the window already holds. Force an authoritative
 * latest page and apply it as an upsert instead of replacing the window: rows
 * present in the response are replaced by id, while already-loaded rows older
 * than the latest page and the hasMore/oldest cursor and context survive. An
 * older load can complete alongside the recovery until an epoch reset. Rows
 * older than the latest page are not re-fetched — a live tool-call tick
 * always updates a row inside the newest page, so in-place updates are
 * recovered without discarding scrolled-back history. A failed recovery
 * fetch leaves the flag set, so the next sync retries the latest page. Cold
 * or structurally invalidated windows have nothing to preserve and keep the
 * plain reset choreography.
 *
 * The latest page only covers the newest rows, so a warm window whose cached
 * tail sits below the page's oldest row would keep a permanent hole between
 * the two (the advanced newest cursor never fills it). The catch-up therefore
 * runs first: a plain cursor sync pulls every row the window missed, then the
 * upsert refreshes in-place merged rows. Cost: one extra round trip on
 * reconnect.
 */
export function recoverWindowAfterGapResume(api: ApiClient, sessionId: string): Promise<void> {
    if (messageWindowTargetLocks.has(sessionId)) {
        return Promise.resolve()
    }
    const previous = states.get(sessionId)
    if (
        !previous
        || previous.requiresLatestReset
        || previous.verifiedThrough === null
        || previous.epoch === null
    ) {
        return syncTailMessages(api, sessionId)
    }
    updateState(sessionId, (current) => buildState(current, { pendingGapRecovery: true }))
    // Observation only (load_incomplete): a resume-with-gap handshake armed
    // the authoritative catch-up + upsert reconciliation.
    try {
        telemetryClient.capture('diag', 'load_incomplete', {
            signal: 'gap-recovery'
        }, { sessionId, severity: 'info' })
    } catch {
        // fail-silent
    }
    return syncTailMessages(api, sessionId)
}

/**
 * Mark a session as being opened for a specific historical search target.
 * Background reconnect/SSE refreshes must not reclaim that window before the
 * targeted context has rendered.
 */
export function setMessageWindowTargetLock(sessionId: string, locked: boolean): void {
    if (locked) {
        messageWindowTargetLocks.add(sessionId)
        cancelTailSync(sessionId)
        return
    }
    messageWindowTargetLocks.delete(sessionId)
    evictExcessInactiveWindows()
}

/**
 * Drop an in-flight latest-page reconciliation (and any pending cached
 * re-entry flag) when a targeted history load takes ownership of the window.
 * Cuts the request on the wire as well as invalidating its generation so the
 * large page stops consuming bandwidth and cannot block the targeted load.
 */
export function cancelTailSync(sessionId: string): void {
    const controller = tailSyncControllers.get(sessionId)
    const state = states.get(sessionId)
    if (!controller?.running && !tailSyncRequests.has(sessionId) && !state?.isSyncingTail && !state?.preferLatestOnActivation) {
        return
    }
    cutTailSyncRequest(sessionId)
    tailSyncControllers.delete(sessionId)
    clearTailSyncRetry(sessionId)
    updateState(sessionId, (previous) => buildState(previous, {
        syncGeneration: previous.syncGeneration + 1,
        isSyncingTail: false,
        preferLatestOnActivation: false,
        warning: null,
        loadFailed: false
    }), true)
}

export async function fetchOlderMessages(
    api: ApiClient,
    sessionId: string,
    options: {
        onBeforeApply?: (historyVersion: number) => boolean
    } = {}
): Promise<OlderLoadOutcome> {
    const initial = getState(sessionId)
    if (isReadingTimeline(initial) && visibleStart(initial) && !initial.isLoadingMore) {
        const { start } = readingSlice(initial.messages, visibleStart(initial), OLDER_LOAD_WINDOW_SIZE)
        if (start > 0) {
            const historyVersion = initial.historyVersion + 1
            if (options.onBeforeApply && !options.onBeforeApply(historyVersion)) {
                return { kind: 'stopped', reason: 'invalidated' }
            }
            const offset = Math.max(0, start - PAGE_SIZE)
            setState(sessionId, buildState(initial, {
                viewMode: 'history',
                readingStartId: offset ? initial.messages[offset]!.id : null,
                historyVersion
            }), true)
            return { kind: 'applied', historyVersion, hasMore: offset > 0 || initial.hasMore, addedRenderableCount: start - offset }
        }
    }
    const reader = pagingWindow(initial)
    const before = readPosition(reader.oldestPositionAt, reader.oldestPositionSeq)
    const exclusiveSync = initial.isSyncingTail && (initial.epoch === null || initial.requiresLatestReset || initial.preferLatestOnActivation)
    if (exclusiveSync || initial.isLoadingMore) {
        return { kind: 'stopped', reason: 'busy' }
    }
    if (!reader.hasMore) {
        return { kind: 'stopped', reason: 'exhausted' }
    }
    if (!before) {
        return { kind: 'stopped', reason: 'unavailable' }
    }
    const generation = initial.olderGeneration + 1
    updateState(sessionId, (previous) => buildState(previous, {
        olderGeneration: generation,
        isLoadingMore: true,
        warning: null,
        pageLoadError: null
    }))
    cutPageLoadRequest(sessionId)
    const cut = new AbortController()
    readerRequests.add(cut)
    pageLoadRequests.set(sessionId, cut)
    const releaseWarmup = holdSessionWarmup(api)

    try {
        const response = await requestTailSyncPage(cut.signal, (signal) => api.getMessages(sessionId, {
            beforeAt: before.at,
            beforeSeq: before.seq,
            limit: PAGE_SIZE
        }, signal))
        if (getState(sessionId).olderGeneration !== generation) {
            return { kind: 'stopped', reason: 'invalidated' }
        }

        if (initial.epoch !== null && (response.page.reset || response.page.epoch !== initial.epoch)) {
            const current = getState(sessionId)
            if (current.olderGeneration !== generation) {
                return { kind: 'stopped', reason: 'invalidated' }
            }
            markMessageWindowForLatestReset(sessionId, current.messages)
            await syncTailMessages(api, sessionId, { ensureAfterCurrent: true })
            return { kind: 'stopped', reason: 'epoch-reset' }
        }

        const nextBefore = readPosition(response.page.nextBeforeAt, response.page.nextBeforeSeq)
        if (response.page.hasMore && (!nextBefore || comparePosition(nextBefore, before) >= 0)) {
            throw new Error('Older message cursor did not advance')
        }
        let historyVersion = 0
        let addedRenderableCount = 0
        let applyRejected = false
        // Prepend trimming and its prepared scroll restore must reach the UI
        // in one publication; the normal 150ms notification throttle would
        // expose rows that this state has already evicted.
        updateState(sessionId, (previous) => {
            if (previous.olderGeneration !== generation) return previous
            for (const row of response.messages) olderPageRows.add(row)
            const window = pagingWindow(previous)
            addedRenderableCount = countNewRenderableMessages(window, response.messages)
            const nextHistoryVersion = previous.historyVersion + 1
            if (options.onBeforeApply && !options.onBeforeApply(nextHistoryVersion)) {
                applyRejected = true
                return buildState(previous, {
                    olderGeneration: previous.olderGeneration + 1,
                    isLoadingMore: false,
                    warning: null
                })
            }
            const merged = mergeIntoWindow(window, response.messages, {
                mode: 'prepend',
                regularLimit: OLDER_LOAD_WINDOW_SIZE
            })
            historyVersion = nextHistoryVersion
            // Cursor clamping and head preservation now happen inside
            // mergeIntoWindow, so every path that trims from the newest end
            // behaves the same.
            return applyReadingPage(previous, buildState(merged, {
                hasMore: response.page.hasMore,
                epoch: response.page.epoch,
                oldestPositionAt: response.page.nextBeforeAt,
                oldestPositionSeq: response.page.nextBeforeSeq,
                isLoadingMore: false,
                historyVersion,
                warning: null,
                pageLoadError: null
            }))
        }, true)
        if (applyRejected || historyVersion === 0) {
            return { kind: 'stopped', reason: 'invalidated' }
        }
        return {
            kind: 'applied',
            historyVersion,
            hasMore: response.page.hasMore,
            addedRenderableCount
        }
    } catch (error) {
        if (getState(sessionId).olderGeneration !== generation) {
            return { kind: 'stopped', reason: 'invalidated' }
        }
        const loadError = error instanceof Error
            ? error
            : new Error('Failed to load older messages')
        updateState(sessionId, (previous) => {
            if (previous.olderGeneration !== generation) return previous
            return buildState(previous, {
                isLoadingMore: false,
                warning: loadError.message,
                pageLoadError: { kind: 'older' }
            })
        }, true)
        return { kind: 'failed', error: loadError }
    } finally {
        releaseWarmup()
        if (pageLoadRequests.get(sessionId) === cut) {
            pageLoadRequests.delete(sessionId)
        }
    }
}

/**
 * Replace the server portion of the window with a bounded context around a
 * search hit. This avoids walking hundreds of older pages just to reveal one
 * message, while keeping queued/optimistic local rows visible.
 */
export async function loadMessageContext(
    api: ApiClient,
    sessionId: string,
    messageId: string
): Promise<boolean> {
    // HappyThread may call this from a child layout effect. Yield to the next
    // task so the parent useMessages layout effect can register the initial
    // tail sync before we inspect the window and start a competing context
    // request.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    let initial = getState(sessionId)
    const activeTailSync = tailSyncControllers.get(sessionId)
    if (initial.isSyncingTail || activeTailSync?.running) {
        if (activeTailSync?.running) {
            await waitForTailSyncDrain(sessionId, activeTailSync, activeTailSync.running)
        }
        initial = getState(sessionId)
    }
    if (initial.isSyncingTail || initial.isLoadingMore) {
        return false
    }

    const requestBaseline = new Map(initial.messages.map((message) => [message.id, message]))
    const generation = initial.olderGeneration + 1
    updateState(sessionId, (previous) => buildState(previous, {
        olderGeneration: generation,
        isLoadingMore: true,
        warning: null,
        pageLoadError: null
    }), true)
    cutPageLoadRequest(sessionId)
    const cut = new AbortController()
    pageLoadRequests.set(sessionId, cut)
    const releaseWarmup = holdSessionWarmup(api)

    try {
        const response = await requestTailSyncPage(cut.signal, (signal) => (
            api.getMessageContext(sessionId, messageId, { signal })
        ))
        if (getState(sessionId).olderGeneration !== generation) {
            return false
        }

        if (!response) {
            updateState(sessionId, (previous) => {
                if (previous.olderGeneration !== generation) return previous
                return buildState(previous, {
                    // The cached window may predate appends or a rewind. Force
                    // the next tail sync to replace it instead of leaving a
                    // stale suffix rendered behind the dismissed jump.
                    requiresLatestReset: previous.messages.length > 0 || previous.requiresLatestReset,
                    isLoadingMore: false,
                    warning: null
                })
            }, true)
            return false
        }

        const retained = response.messages.filter(shouldRetainWindowMessage)
        if (!retained.some((message) => message.id === response.targetMessageId)) {
            updateState(sessionId, (previous) => {
                if (previous.olderGeneration !== generation) return previous
                return buildState(previous, {
                    requiresLatestReset: previous.messages.length > 0 || previous.requiresLatestReset,
                    isLoadingMore: false,
                    warning: 'The searched message is no longer available'
                })
            }, true)
            return false
        }

        let applied = false
        updateState(sessionId, (previous) => {
            if (previous.olderGeneration !== generation) return previous

            const preservedLocalMessages = previous.messages.filter((message) => (
                optimisticMessage(message) || isQueuedForInvocation(message)
            ))
            const concurrentMessages = previous.messages.filter((message) => (
                requestBaseline.get(message.id) !== message
            ))
            const merged = mergeMessages(
                mergeMessages(preservedLocalMessages, retained),
                concurrentMessages
            )
            const { kept } = trimPreservingQueued(merged, OLDER_LOAD_WINDOW_SIZE, 'prepend')
            applied = true
            // The window stops well short of the head. Keep newestPosition* on
            // the head for tail sync, and track the window's own newest row
            // separately so the reader can page forward across the gap.
            // Derive from the contiguous context rows only. `kept` also holds
            // rows that arrived over SSE while the request was in flight, and
            // the hub deliberately appends pending prompts to the context
            // response out-of-band ("pending rows must not change the bounded
            // context's pagination cursor", messageService.ts). Either would
            // push the cursor past the window and strand the history between.
            const contiguous = retained.filter((message) => (
                !isQueuedForInvocation(message) && !optimisticMessage(message)
            ))
            const contextNewest = derivePosition(contiguous, 'newest')
            const snapshotHead = pagePosition(
                response.page.snapshotHeadAt,
                response.page.snapshotHeadSeq
            )
            return buildState(previous, {
                messages: kept,
                hasMore: response.page.hasMore,
                epoch: response.page.epoch,
                viewMode: 'history',
                bufferedHistory: false,
                readingStartId: null,
                oldestPositionAt: response.page.nextBeforeAt,
                oldestPositionSeq: response.page.nextBeforeSeq,
                newestPositionAt: response.page.snapshotHeadAt,
                newestPositionSeq: response.page.snapshotHeadSeq,
                contextNewestAt: contextNewest?.at ?? null,
                contextNewestSeq: contextNewest?.seq ?? null,
                hasMoreNewer: contextNewest !== null
                    && snapshotHead !== null
                    && comparePosition(contextNewest, snapshotHead) < 0,
                requiresLatestReset: true,
                isLoadingMore: false,
                historyVersion: previous.historyVersion + 1,
                warning: null,
                pageLoadError: null
            })
        }, true)
        return applied
    } catch (error) {
        if (getState(sessionId).olderGeneration !== generation) {
            return false
        }
        updateState(sessionId, (previous) => {
            if (previous.olderGeneration !== generation) return previous
            return buildState(previous, {
                isLoadingMore: false,
                warning: error instanceof Error ? error.message : 'Failed to load the searched message',
                pageLoadError: { kind: 'context', targetMessageId: messageId }
            })
        }, true)
        return false
    } finally {
        releaseWarmup()
        if (pageLoadRequests.get(sessionId) === cut) {
            pageLoadRequests.delete(sessionId)
        }
    }
}

/**
 * Load one bounded page of messages after a context window's newest row.
 *
 * A search jump leaves the window stranded in the middle of the session: the
 * head is recorded for tail sync, but nothing fills the gap between the two,
 * so scrolling down used to dead-end. This walks that gap forward a page at a
 * time, and reports when the window has finally caught up with the head.
 */
export async function fetchNewerMessages(
    api: ApiClient,
    sessionId: string,
    options: {
        /**
         * Resolves the row the reader is anchored to, read at apply time
         * rather than request time. Forward paging trims from the old end, and
         * the reader can scroll during a slow page — a value captured when the
         * request started would protect the row they have already left.
         */
        resolvePreserveMessageId?: () => string | null
    } = {}
): Promise<NewerLoadOutcome> {
    const initial = getState(sessionId)
    if (isReadingTimeline(initial) && initial.viewMode === 'history' && !initial.isLoadingMore) {
        const { start, end } = readingSlice(initial.messages, visibleStart(initial), OLDER_LOAD_WINDOW_SIZE)
        if (end < initial.messages.length) {
            const anchor = options.resolvePreserveMessageId?.()
            const index = anchor ? initial.messages.findIndex(row => row.id === anchor || row.localId === anchor) : -1
            const offset = Math.min(start + PAGE_SIZE, initial.messages.length - OLDER_LOAD_WINDOW_SIZE,
                index >= start ? index : Infinity)
            if (offset <= start) return { kind: 'stopped', reason: 'busy' }
            setState(sessionId, buildState(initial, {
                readingStartId: initial.messages[offset]!.id, historyVersion: initial.historyVersion + 1
            }), true)
            return { kind: offset + OLDER_LOAD_WINDOW_SIZE === initial.messages.length ? 'caught-up' : 'loaded', added: offset - start }
        }
    }
    if ((initial.isSyncingTail && !initial.pinned) || initial.isLoadingMore) {
        return { kind: 'stopped', reason: 'busy' }
    }
    if (!getTimelineView(sessionId).hasMoreNewer) {
        return { kind: 'stopped', reason: 'exhausted' }
    }
    const after = initial.pinned?.after ?? readPosition(initial.contextNewestAt, initial.contextNewestSeq)
    if (!after) {
        return { kind: 'stopped', reason: 'unavailable' }
    }

    const generation = initial.olderGeneration + 1
    updateState(sessionId, (previous) => buildState(previous, {
        olderGeneration: generation,
        isLoadingMore: true,
        warning: null,
        pageLoadError: null
    }))
    cutPageLoadRequest(sessionId)
    const cut = new AbortController()
    // Detached forward reads are also safe alongside a tail tick.
    if (initial.pinned) readerRequests.add(cut)
    pageLoadRequests.set(sessionId, cut)
    const releaseWarmup = holdSessionWarmup(api)

    try {
        const response = cachedForwardPage(initial, after)
            ?? await requestTailSyncPage(cut.signal, (signal) => api.getMessages(sessionId, {
                afterAt: after.at,
                afterSeq: after.seq,
                limit: PAGE_SIZE
            }, signal))
        if (getState(sessionId).olderGeneration !== generation) {
            return { kind: 'stopped', reason: 'invalidated' }
        }
        if (initial.epoch !== null && (response.page.reset || response.page.epoch !== initial.epoch)) {
            // The history changed under us; the same authoritative refresh the
            // older path uses also releases the search lock.
            const current = getState(sessionId)
            markMessageWindowForLatestReset(sessionId, current.messages)
            await syncTailMessages(api, sessionId, { ensureAfterCurrent: true })
            return { kind: 'stopped', reason: 'epoch-reset' }
        }

        const forward = readPosition(response.page.nextAfterAt, response.page.nextAfterSeq)
        if (response.page.hasMore && (!forward || comparePosition(forward, after) <= 0)) {
            throw new Error('Newer message cursor did not advance')
        }
        const retained = response.messages.filter(shouldRetainWindowMessage)
        let added = 0
        updateState(sessionId, (previous) => {
            if (previous.olderGeneration !== generation) return previous
            const reader = pagingWindow(previous)
            const merged = mergeMessages(reader.messages, retained)
            // Trim from the old end: the reader is moving forward, so the
            // newly appended rows are the ones that must survive — unless the
            // reader is anchored in the rows that would go, in which case keep
            // the window longer rather than moving them.
            const preserveMessageId = options.resolvePreserveMessageId?.() ?? null
            const anchorIndex = preserveMessageId
                ? merged.findIndex((message) => (
                    message.id === preserveMessageId
                    || message.localId === preserveMessageId
                ))
                : -1
            const trimLimit = anchorIndex >= 0
                ? Math.max(HISTORY_WINDOW_SIZE, merged.length - anchorIndex)
                : HISTORY_WINDOW_SIZE
            const { kept } = trimPreservingQueued(merged, trimLimit, 'append')
            added = kept.length - reader.messages.length
            // Advance from the page's own boundary rather than the merged
            // window: an SSE row appended at the live head would otherwise
            // look like we had caught up, skipping everything in between.
            const contextNewest = forward ?? derivePosition(retained, 'newest') ?? after
            const oldest = derivePosition(kept, 'oldest')
            // The session can grow after the context was loaded, so trust the
            // head this response reports over the one recorded back then. A
            // page that says there is more is never "caught up", whatever an
            // older head would imply.
            const responseHead = pagePosition(
                response.page.snapshotHeadAt,
                response.page.snapshotHeadSeq
            )
            const recordedHead = readPosition(
                previous.newestPositionAt,
                previous.newestPositionSeq
            )
            const head = responseHead && recordedHead
                ? (comparePosition(responseHead, recordedHead) > 0 ? responseHead : recordedHead)
                : responseHead ?? recordedHead
            const caughtUp = !response.page.hasMore
            return applyReadingPage(previous, buildState(reader, {
                messages: kept,
                isLoadingMore: false,
                // Trimming the old end means older paging is live again even if
                // the context page had already reached the start.
                hasMore: reader.hasMore || kept.length < merged.length,
                oldestPositionAt: oldest?.at ?? reader.oldestPositionAt,
                oldestPositionSeq: oldest?.seq ?? reader.oldestPositionSeq,
                contextNewestAt: contextNewest?.at ?? previous.contextNewestAt,
                contextNewestSeq: contextNewest?.seq ?? previous.contextNewestSeq,
                // Keep the freshest head so later comparisons do not regress.
                ...(head ? { newestPositionAt: head.at, newestPositionSeq: head.seq } : {}),
                hasMoreNewer: !caughtUp,
                historyVersion: previous.historyVersion + 1,
                warning: null,
                pageLoadError: null
            }))
        }, true)

        const settled = getTimelineView(sessionId)
        return settled.hasMoreNewer
            ? { kind: 'loaded', added }
            : { kind: 'caught-up', added }
    } catch (error) {
        if (getState(sessionId).olderGeneration !== generation) {
            return { kind: 'stopped', reason: 'invalidated' }
        }
        updateState(sessionId, (previous) => {
            if (previous.olderGeneration !== generation) return previous
            return buildState(previous, {
                isLoadingMore: false,
                warning: error instanceof Error ? error.message : 'Failed to load newer messages',
                pageLoadError: { kind: 'newer' }
            })
        }, true)
        return { kind: 'stopped', reason: 'failed' }
    } finally {
        releaseWarmup()
        if (pageLoadRequests.get(sessionId) === cut) {
            pageLoadRequests.delete(sessionId)
        }
    }
}

export function cancelOlderMessageLoad(sessionId: string): void {
    updateState(sessionId, (previous) => {
        if (!previous.isLoadingMore) {
            return previous
        }
        return buildState(previous, {
            olderGeneration: previous.olderGeneration + 1,
            isLoadingMore: false,
            warning: null,
            pageLoadError: null
        })
    }, true)
    // The reader stopped waiting: the page's generation is spent, and its request is cut with it.
    cutPageLoadRequest(sessionId)
}

export function setMessageViewMode(sessionId: string, mode: MessageViewMode): void {
    if (mode === 'tail') {
        messageWindowTargetLocks.delete(sessionId)
    }
    updateState(sessionId, (previous) => {
        if (previous.viewMode === mode) {
            return previous
        }
        if (mode === 'history') {
            return buildState(previous, { viewMode: 'history', readingStartId: visibleStart(previous) })
        }
        return enterTailMode(previous)
    }, true)
}

/** The id of the text stream a row belongs to when that row is the stream's settled line, not one of its live snapshots. */
function settledTextStreamId(message: DecryptedMessage): string | null {
    return getTextLiveStreamId(message.content) === null ? getTextStreamId(message.content) : null
}

/** The same for a reasoning stream. */
function settledReasoningStreamId(message: DecryptedMessage): string | null {
    return getLiveReasoningStreamId(message.content) === null ? getReasoningStreamId(message.content) : null
}

/**
 * Whether the window already holds the settled line of a live snapshot's
 * stream. The hub sweeps a stream's live snapshots once its line lands
 * (`addMessageSweepingLiveSnapshots`), but the event stream's replay still
 * carries the snapshot it wrote just before. Applied after the line reached
 * the window — a resumed stream replays after the open's reconcile — the
 * snapshot would stand in the window as a row the hub no longer has, until a
 * reconcile under a moved-on epoch dropped it. While a stream is still
 * streaming (its snapshots held, its line not yet) nothing is held back.
 */
function settledStreamHeld(messages: ReadonlyArray<DecryptedMessage>, snapshot: DecryptedMessage): boolean {
    const textStream = getTextLiveStreamId(snapshot.content)
    if (textStream !== null) {
        return messages.some((message) => settledTextStreamId(message) === textStream)
    }
    const reasoningStream = getLiveReasoningStreamId(snapshot.content)
    if (reasoningStream !== null) {
        return messages.some((message) => settledReasoningStreamId(message) === reasoningStream)
    }
    return false
}

function streamMapKey(sessionId: string, streamId: string): string {
    return `${sessionId}:${streamId}`
}

function clearSessionActiveStreams(sessionId: string): void {
    const prefix = `${sessionId}:`
    for (const key of [...activeStreams.keys()]) {
        if (key.startsWith(prefix)) {
            activeStreams.delete(key)
        }
    }
}

function buildLiveStreamMessage(entry: ActiveDeltaStream): DecryptedMessage {
    const data = entry.kind === 'text'
        ? {
            type: 'message' as const,
            id: entry.streamId,
            message: entry.text,
            streamSnapshot: true as const,
            live: true as const
        }
        : {
            type: 'reasoning' as const,
            id: entry.streamId,
            message: entry.text,
            live: true as const
        }

    return {
        id: `live-stream:${entry.streamId}`,
        seq: null,
        localId: null,
        createdAt: entry.createdAt,
        content: {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data
            },
            meta: {
                sentFrom: 'cli'
            }
        }
    }
}

function upsertLiveStreamMessageInPlace(sessionId: string, entry: ActiveDeltaStream): void {
    const liveMessage = buildLiveStreamMessage(entry)
    updateState(sessionId, (previous) => {
        if (settledStreamHeld(previous.messages, liveMessage)) {
            activeStreams.delete(streamMapKey(sessionId, entry.streamId))
            return previous
        }
        const index = previous.messages.findIndex((msg) => msg.id === liveMessage.id)
        if (index !== -1) {
            const messages = previous.messages.slice()
            messages[index] = liveMessage
            return buildState(previous, {
                messages,
                tailRevision: previous.tailRevision + 1
            })
        }
        return mergeIntoWindow(previous, [liveMessage], {
            advanceTailRevision: true
        })
    })
}

export function applyStreamBaseline(sessionId: string, event: StreamBaselineEvent): void {
    const entry: ActiveDeltaStream = {
        streamId: event.streamId,
        kind: event.kind,
        seq: event.seq,
        text: event.text,
        createdAt: event.createdAt ?? Date.now()
    }
    activeStreams.set(streamMapKey(sessionId, event.streamId), entry)
    upsertLiveStreamMessageInPlace(sessionId, entry)
}

export function applyStreamDelta(
    sessionId: string,
    event: StreamDeltaEvent,
    api?: ApiClient | null
): StreamDeltaOutcome {
    const key = streamMapKey(sessionId, event.streamId)
    const state = getState(sessionId)
    const probeMessage = buildLiveStreamMessage({
        streamId: event.streamId,
        kind: event.kind,
        seq: event.seq,
        text: '',
        createdAt: event.createdAt ?? Date.now()
    })
    if (settledStreamHeld(state.messages, probeMessage)) {
        activeStreams.delete(key)
        return 'ignored'
    }

    const triggerGapHeal = (): StreamDeltaOutcome => {
        activeStreams.delete(key)
        const effectiveApi = api ?? lastApiBySession.get(sessionId) ?? tailSyncControllers.get(sessionId)?.api ?? null
        if (effectiveApi) {
            void syncTailMessages(effectiveApi, sessionId)
        }
        return 'gap'
    }

    const existing = activeStreams.get(key)
    if (!existing) {
        if (event.offset !== 0) {
            return triggerGapHeal()
        }
        const created: ActiveDeltaStream = {
            streamId: event.streamId,
            kind: event.kind,
            seq: event.seq,
            text: event.delta,
            createdAt: event.createdAt ?? Date.now()
        }
        activeStreams.set(key, created)
        upsertLiveStreamMessageInPlace(sessionId, created)
        return 'applied'
    }

    if (existing.kind !== event.kind) {
        return triggerGapHeal()
    }

    if (event.offset === existing.text.length) {
        existing.text += event.delta
        existing.seq = event.seq
        upsertLiveStreamMessageInPlace(sessionId, existing)
        return 'applied'
    }

    // Duplicate/replayed chunk already present in buffer: idempotent no-op.
    if (
        event.offset < existing.text.length
        && event.offset + event.delta.length <= existing.text.length
        && existing.text.slice(event.offset, event.offset + event.delta.length) === event.delta
    ) {
        return 'ignored'
    }

    // Non-contiguous offset jump or divergent overlap: self-heal via normal tail sync.
    return triggerGapHeal()
}

export function applyStreamEnd(
    sessionId: string,
    event: StreamEndEvent,
    api?: ApiClient | null
): void {
    const key = streamMapKey(sessionId, event.streamId)
    const existing = activeStreams.get(key)
    activeStreams.delete(key)
    if (event.finalText !== undefined) {
        const finalEntry: ActiveDeltaStream = {
            streamId: event.streamId,
            kind: event.kind,
            seq: existing?.seq ?? 0,
            text: event.finalText,
            createdAt: existing?.createdAt ?? Date.now()
        }
        upsertLiveStreamMessageInPlace(sessionId, finalEntry)
    }
    if (event.reason === 'overflow') {
        const effectiveApi = api ?? lastApiBySession.get(sessionId) ?? tailSyncControllers.get(sessionId)?.api ?? null
        if (effectiveApi) {
            void syncTailMessages(effectiveApi, sessionId)
        }
    }
}

export function loadFullMessage(
    api: ApiClient,
    sessionId: string,
    messageId: string
): Promise<DecryptedMessage | null> {
    if (!sessionId || !messageId) {
        return Promise.resolve(null)
    }
    const existing = getTimelineView(sessionId).messages.find((message) => message.id === messageId)
    if (existing && !existing.truncatedContent) {
        return Promise.resolve(existing)
    }

    const key = `${sessionId}:${messageId}`
    const inFlight = inFlightFullMessages.get(key)
    if (inFlight) {
        return inFlight
    }

    const generation = scopeGeneration
    const request = api.getMessage(sessionId, messageId)
        .then(({ message }) => {
            if (generation !== scopeGeneration || inFlightFullMessages.get(key) !== request) return null
            updateState(sessionId, (previous) => {
                const rows = previous.pinned?.rows ?? previous.messages
                const index = rows.findIndex((row) => row.id === messageId)
                if (index === -1) {
                    return previous
                }
                const current = rows[index]!
                if (existing && current !== existing) return previous
                const nextRow: DecryptedMessage = {
                    ...message,
                    ...(current.status && message.status === undefined ? { status: current.status } : {}),
                    ...(current.steered && !message.steered ? { steered: true } : {})
                }
                delete nextRow.truncatedContent
                const messages = rows.slice()
                messages[index] = nextRow
                return previous.pinned
                    ? buildState(previous, { pinned: { ...previous.pinned, rows: messages } })
                    : buildState(previous, { messages })
            }, true)
            return message
        })
        .finally(() => {
            if (inFlightFullMessages.get(key) === request) {
                inFlightFullMessages.delete(key)
            }
        })

    inFlightFullMessages.set(key, request)
    return request
}

export function ingestIncomingMessages(sessionId: string, incoming: DecryptedMessage[]): void {
    if (incoming.length === 0) return
    for (const message of incoming) {
        const settledText = settledTextStreamId(message)
        if (settledText !== null) {
            activeStreams.delete(streamMapKey(sessionId, settledText))
        }
        const settledReasoning = settledReasoningStreamId(message)
        if (settledReasoning !== null) {
            activeStreams.delete(streamMapKey(sessionId, settledReasoning))
        }
    }
    updateState(sessionId, (previous) => {
        const retained = incoming.filter((message) => !settledStreamHeld(previous.messages, message))
        if (retained.length === 0) return previous
        // Keep observed progress for the shared protocol. getTimelineView gates
        // display receipts; only a paged read can advance verifiedThrough.
        // An in-place edit can address the pinned interval, even when its row
        // is no longer reachable from the live tail. Do not re-insert a
        // distant row into the tail's pagination interval.
        let tail = retained
        if (previous.pinned) {
            const edits = retained.filter(row => previous.pinned!.rows.some(held => held.id === row.id))
            if (edits.length) {
                const rows = mergeMessages(previous.pinned.rows, edits)
                previous = buildState(previous, { pinned: { ...previous.pinned, rows } })
                tail = retained.filter(row => !edits.includes(row) || previous.messages.some(held => held.id === row.id))
            }
        }
        const merged = mergeIntoWindow(previous, tail, { advanceTailRevision: true })
        if (merged.epoch === null || merged.requiresLatestReset) return merged
        const observed = maxPosition(derivePosition(retained, 'newest'), getObservedHead(merged))
        return buildState(merged, {
            readThroughRevision: merged.readThroughRevision === undefined ? undefined
                : Math.max(merged.readThroughRevision, ...retained.map(message => message.contentRevision ?? 0)),
            newestPositionAt: observed?.at ?? null,
            newestPositionSeq: observed?.seq ?? null
        })
    })
}

export function getMessageWindowState(sessionId: string): MessageWindowState {
    return getState(sessionId)
}

/**
 * The epoch to ask the reconcile's fingerprint list for when this session is
 * tapped, or null when the list would not pay: the window has no cursor or
 * epoch yet (a cold open), is waiting for an authoritative replacement, or
 * holds fewer fingerprinted rows than make the list cheaper than the page.
 */
export function getReconcileManifestEpoch(sessionId: string): number | null {
    const state = getState(sessionId)
    if (state.epoch === null || state.requiresLatestReset || state.verifiedThrough === null) return null
    let labelled = 0
    for (const message of state.messages) {
        if (message.rowHash !== undefined) labelled += 1
    }
    return labelled >= RECONCILE_MIN_LABELLED_ROWS ? state.epoch : null
}

/**
 * Whether an open's own reconcile has not left the window current: nothing was
 * ever read into it, a replacement or a recovery is still pending and nothing
 * is running it, or the last sync warned. The session's event stream asks for
 * a recovery on its first connection only then; otherwise the open's first
 * sync has done it, or is doing it.
 */
export function windowNeedsReconcile(sessionId: string): boolean {
    const state = getState(sessionId)
    if (state.warning !== null || state.requiresLatestReset) return true
    if (state.isSyncingTail) {
        // A cold window's first page is still out: joining that sync is all a
        // recovery could do. A cached window's first page arms its own
        // reconcile when it lands.
        return state.epoch === null
    }
    const head = getObservedHead(state)
    return state.epoch === null || state.pendingGapRecovery
        || (head !== null && (!state.verifiedThrough || comparePosition(head, state.verifiedThrough) > 0))
}

export type MessageWindowInventoryWindow = {
    messageCount: number
    approxBytes: number
    persisted: boolean
    active: boolean
}

export type MessageWindowInventory = {
    sessionsHeld: number
    storageUsedBytes: number
    windows: MessageWindowInventoryWindow[]
}

/** Snapshot of the message-window cache for the client_window_inventory
 * telemetry event (30min + local-midnight cadence). Observation only; never
 * mutates store or storage. `approxBytes` uses the persisted raw.length
 * metric (chars); windows still in memory only are estimated from the same
 * persisted payload shape. `windows` is capped at the schema's 128 entries —
 * truncation drops the least-recently-touched entries last (Map iteration is
 * access-ordered). */
export function collectWindowInventory(): MessageWindowInventory {
    const windows: MessageWindowInventoryWindow[] = []
    const inventoryIds = new Set<string>(readLru())
    let storageUsedBytes = 0
    for (const sessionId of idbPersistedBytes.keys()) {
        inventoryIds.add(sessionId)
    }
    for (const sessionId of states.keys()) {
        inventoryIds.add(sessionId)
    }
    for (const sessionId of inventoryIds) {
        try {
            const idbBytes = idbPersistedBytes.get(sessionId)
            if (idbBytes !== undefined) {
                storageUsedBytes += idbBytes
                continue
            }
            const raw = readPersistedRaw(sessionId)
            if (raw) {
                storageUsedBytes += raw.length
            }
        } catch {
            // fail-silent: unreadable storage contributes nothing
        }
    }
    for (const [sessionId, state] of states) {
        try {
            const idbBytes = idbPersistedBytes.get(sessionId)
            const raw = idbBytes === undefined ? readPersistedRaw(sessionId) : null
            const persisted = idbBytes !== undefined || raw !== null
            let approxBytes = idbBytes ?? (raw ? raw.length : 0)
            if (!persisted) {
                try {
                    approxBytes = estimateStructuredBytes(buildPersistedPayload(state))
                } catch {
                    approxBytes = 0
                }
            }
            windows.push({
                messageCount: state.messages.length,
                approxBytes,
                persisted,
                active: (listeners.get(sessionId)?.size ?? 0) > 0
            })
        } catch {
            // fail-silent per window
        }
    }
    return {
        sessionsHeld: states.size,
        storageUsedBytes,
        windows: windows.slice(0, 128)
    }
}

export function subscribeMessageWindow(sessionId: string, listener: () => void): () => void {
    touchSessionAccess(sessionId)
    const subscribers = listeners.get(sessionId) ?? new Set()
    subscribers.add(listener)
    listeners.set(sessionId, subscribers)
    return () => {
        const current = listeners.get(sessionId)
        if (!current) return
        current.delete(listener)
        if (current.size === 0) {
            listeners.delete(sessionId)
            touchSessionAccess(sessionId)
            evictExcessInactiveWindows(sessionId)
        }
    }
}

export function clearMessageWindow(sessionId: string): void {
    messageWindowTargetLocks.delete(sessionId)
    tailSyncControllers.delete(sessionId)
    clearSessionActiveStreams(sessionId)
    clearTailSyncRetry(sessionId)
    cutSpentRequests(sessionId)
    const previous = states.get(sessionId)
    if (!previous) {
        clearPersistedState(sessionId)
        return
    }
    setState(sessionId, {
        ...createState(sessionId),
        syncGeneration: previous.syncGeneration + 1,
        olderGeneration: previous.olderGeneration + 1
    }, true)
    clearPersistedState(sessionId)
}

function markMessageWindowForLatestReset(sessionId: string, messages: DecryptedMessage[]): void {
    const previous = states.get(sessionId)
    if (!previous) return

    // A rewind/invalidation is authoritative and must refresh even when a
    // historical search target previously paused background tail sync.
    messageWindowTargetLocks.delete(sessionId)
    tailSyncControllers.delete(sessionId)
    clearTailSyncRetry(sessionId)
    cutSpentRequests(sessionId)
    clearPersistedState(sessionId)
    setState(sessionId, buildState(previous, {
        messages,
        epoch: null,
        contextNewestAt: null,
        contextNewestSeq: null,
        hasMoreNewer: false,
        oldestPositionAt: null,
        oldestPositionSeq: null,
        newestPositionAt: null,
        newestPositionSeq: null,
        verifiedThrough: null,
        bufferedHistory: false,
        readingStartId: null,
        requiresLatestReset: true,
        preferLatestOnActivation: false,
        isSyncingTail: true,
        isLoadingMore: false,
        warning: null,
        syncGeneration: previous.syncGeneration + 1,
        olderGeneration: previous.olderGeneration + 1
    }), true)
}

/**
 * Mark the current window stale without exposing an empty transcript while a
 * latest snapshot is fetched. The next tail sync sees `requiresLatestReset`
 * and replaces server rows atomically with the authoritative response.
 */
export function invalidateMessageWindow(sessionId: string): void {
    const previous = states.get(sessionId)
    if (!previous) return

    markMessageWindowForLatestReset(sessionId, previous.messages)
}

/**
 * Apply the known local effect of a successful Rewind before the server
 * snapshot arrives. Rewind removes the boundary message and every later row;
 * retaining the earlier prefix keeps the chat usable and lets the current
 * bottom position clamp directly to the new tail.
 */
export function rewindMessageWindow(sessionId: string, messageLocalId: string): void {
    const previous = states.get(sessionId)
    if (!previous) return

    const applied = appliedRewindLocalIds.get(sessionId) ?? new Set<string>()
    if (applied.has(messageLocalId)) return
    applied.add(messageLocalId)
    appliedRewindLocalIds.set(sessionId, applied)

    const boundaryIndex = previous.messages.findIndex((message) => message.localId === messageLocalId)
    if (boundaryIndex < 0) {
        // The boundary may be outside the current latest window. Without a
        // local boundary, retaining rows could show messages removed by the
        // rewind until the authoritative tail sync completes.
        clearMessageWindow(sessionId)
        return
    }

    const messages = previous.messages.slice(0, boundaryIndex)

    markMessageWindowForLatestReset(sessionId, messages)
}

export function seedMessageWindowFromSession(fromSessionId: string, toSessionId: string): void {
    if (!fromSessionId || !toSessionId || fromSessionId === toSessionId) return
    const source = getState(fromSessionId)
    const target = getState(toSessionId)
    const seeded = buildState(createState(toSessionId), {
        messages: source.messages.map(message => ({ ...message, contentRevision: undefined })),
        hasMore: source.hasMore,
        tailRevision: source.tailRevision,
        oldestPositionAt: source.oldestPositionAt,
        oldestPositionSeq: source.oldestPositionSeq,
        requiresLatestReset: true,
        syncGeneration: target.syncGeneration + 1,
        olderGeneration: target.olderGeneration + 1
    })
    cutSpentRequests(toSessionId)
    tailSyncControllers.delete(toSessionId)
    setState(toSessionId, seeded, true)
}

function isQueuedReconcileCandidate(message: DecryptedMessage): boolean {
    if (!message.localId || !isQueuedForInvocation(message)) return false
    if (!optimisticMessage(message)) return true
    return message.status === 'queued' || message.status === 'sent'
}

export function getQueuedReconcileCandidateLocalIds(sessionId: string): string[] {
    const localIds = new Set<string>()
    for (const message of getState(sessionId).messages) {
        if (isQueuedReconcileCandidate(message)) {
            localIds.add(message.localId!)
        }
    }
    return [...localIds]
}

export function reconcileQueuedLocalIds(
    sessionId: string,
    candidateLocalIds: string[],
    queuedLocalIds: string[]
): void {
    if (candidateLocalIds.length === 0) return
    const candidates = new Set(candidateLocalIds)
    const queued = new Set(queuedLocalIds)
    updateState(sessionId, (previous) => {
        const messages = previous.messages.filter((message) => {
            if (!message.localId || !candidates.has(message.localId)) return true
            return queued.has(message.localId) || !isQueuedReconcileCandidate(message)
        })
        return messages.length === previous.messages.length
            ? previous
            : buildState(previous, { messages })
    }, true)
}

export function appendOptimisticMessage(sessionId: string, message: DecryptedMessage): void {
    updateState(sessionId, (previous) => {
        return mergeIntoWindow(previous, [message], {
            mode: previous.viewMode === 'history' ? 'prepend' : 'append',
            advanceTailRevision: true
        })
    }, true)
}

export function updateMessageStatus(sessionId: string, localId: string, status: MessageStatus): void {
    if (!localId) return
    updateState(sessionId, (previous) => {
        let changed = false
        const messages = previous.messages.map((message) => {
            if (message.localId !== localId || message.status === status) return message
            changed = true
            return { ...message, status }
        })
        return changed ? buildState(previous, { messages }) : previous
    })
}

export function removeOptimisticMessage(sessionId: string, localId: string): void {
    if (!localId) return
    updateState(sessionId, (previous) => {
        const messages = previous.messages.filter(
            (message) => message.localId !== localId && message.id !== localId
        )
        return messages.length === previous.messages.length
            ? previous
            : buildState(previous, { messages })
    }, true)
}

export function markMessagesIndeterminate(sessionId: string, localIds: string[]): void {
    markUnconfirmedDelivery(sessionId, localIds, false)
}

export function markMessagesDispatching(sessionId: string, localIds: string[]): void {
    markUnconfirmedDelivery(sessionId, localIds, true)
}

function markUnconfirmedDelivery(sessionId: string, localIds: string[], dispatching: boolean): void {
    if (localIds.length === 0) return
    const idSet = new Set(localIds)
    updateState(sessionId, (previous) => {
        let changed = false
        const messages = previous.messages.map((message) => {
            if (!message.localId || !idSet.has(message.localId) || typeof message.invokedAt === 'number'
                || (message.deliveryState === 'indeterminate' && Boolean(message.deliveryPending) === dispatching)) return message
            changed = true
            const { deliveryPending: _deliveryPending, ...unconfirmed } = message
            return { ...unconfirmed, deliveryState: 'indeterminate' as const, ...(dispatching ? { deliveryPending: true as const } : {}) }
        })
        return changed ? buildState(previous, { messages }) : previous
    }, true)
}

export function markMessagesRequeued(sessionId: string, localIds: string[]): void {
    if (localIds.length === 0) return
    const idSet = new Set(localIds)
    updateState(sessionId, (previous) => {
        let changed = false
        const messages = previous.messages.map((message) => {
            if (
                !message.localId
                || !idSet.has(message.localId)
                || (message.deliveryState === undefined && message.queueDismissed !== true)
            ) {
                return message
            }
            changed = true
            const {
                deliveryState: _deliveryState,
                deliveryPending: _deliveryPending,
                queueDismissed: _queueDismissed,
                ...requeued
            } = message
            return requeued
        })
        return changed ? buildState(previous, { messages }) : previous
    }, true)
}

export function markMessagesConsumed(
    sessionId: string,
    localIds: string[],
    invokedAt: number,
    steered?: boolean
): void {
    if (localIds.length === 0) return
    const idSet = new Set(localIds)
    updateState(sessionId, (previous) => {
        let changed = false
        const updated = previous.messages.map((message) => {
            // A failed row is this device's own account of a request that failed, and no
            // acknowledgment is for it — unless the hub echoed it: then it is the hub's, and the
            // agent took that row whatever mark this device left on it.
            if (!message.localId || !idSet.has(message.localId) || (message.status === 'failed' && message.id === message.localId)) {
                return message
            }
            const needsStatus = message.status !== 'sent'
            const needsInvokedAt = message.invokedAt === null
            const needsSteered = steered === true && message.steered !== true
            const needsClearDismiss = message.queueDismissed === true || message.deliveryState !== undefined || message.deliveryPending === true
            if (!needsStatus && !needsInvokedAt && !needsSteered && !needsClearDismiss) return message
            changed = true
            const { deliveryState: _deliveryState,
                deliveryPending: _deliveryPending, queueDismissed: _queueDismissed, ...withoutClientHold } = message
            return {
                ...withoutClientHold,
                ...(needsStatus ? { status: 'sent' as MessageStatus } : {}),
                ...(needsInvokedAt ? { invokedAt } : {}),
                ...(needsSteered ? { steered: true } : {})
            }
        })
        if (!changed) return previous
        return buildState(previous, {
            messages: mergeMessages([], updated),
            tailRevision: previous.tailRevision + 1
        })
    })
}

// Conversation caches are what gives room when localStorage is full (see lib/storagePressure): nothing else
// the app keeps there is worth as much and worth as little.
onStoragePressure(giveBackOneWindow)
// A store filled before there was a budget is trimmed as the app starts,
// and legacy v3 localStorage windows migrate smoothly into IndexedDB.
try {
    enforcePersistedWindowBudget()
    scheduleLegacyMigrationOnce()
} catch {
    // fail-silent
}

registerMessageWindowBridge({
    activateMessageWindow,
    applyStreamBaseline,
    applyStreamDelta,
    applyStreamEnd,
    clearMessageWindow,
    collectWindowInventory,
    getMessageWindowEpoch: (sessionId) => getMessageWindowState(sessionId).epoch,
    getReconcileManifestEpoch,
    ingestIncomingMessages,
    loadFullMessage,
    markMessagesConsumed,
    markMessagesDispatching,
    markMessagesIndeterminate,
    markMessagesRequeued,
    noteSessionTap,
    recoverWindowAfterGapResume,
    removeOptimisticMessage,
    rewindMessageWindow,
    syncTailMessages,
    windowNeedsReconcile,
})
