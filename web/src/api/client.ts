import { HUB_CLOCK_HEADER, HubClock, parseHubClockHeader } from '@/lib/hubClock'
import { getConfiguredEndpointPool, isTransportFailureStatus, type EndpointPool } from '@/lib/endpointPool'
// `decodeJwtClaims` reads the token's `ns` (tenant) claim — half of the identity a remembered validator is bound
// to (`noteConditionalIdentity`). `offlineCache` pulls in nothing from this module, so there is no cycle.
import { WARM_BUDGET } from '@/lib/sessionPageWarmup'
import { decodeJwtClaims, estimateStructuredBytes } from '@/lib/offlineCache'
import type {
    AttachedJob,
    BotItemAskRequest,
    BotItemCommentRequest,
    BotItemListResponse,
    BotItemEventsResponse,
    BotDeletedResponse,
    BotListResponse,
    BotResponse,
    BotWorkersResponse,
    CreateBotItemRequest,
    CreateBotRequest,
    CreateSessionTaskRequest,
    NeedsYouResponse,
    SessionTaskDeleteResponse,
    SessionTaskListResponse,
    SessionTaskResponse,
    SessionTaskRunListResponse,
    UpdateBotItemRequest,
    UpdateBotRequest,
    UpdateSessionTaskRequest
} from '@hapi/protocol'
import type {
    AgentModelConfigStatusResponse,
    InspectAgentModelConfigResponse,
    PreviewAgentModelConfigResponse,
    ReapplyAgentModelConfigResponse,
    UpdateAgentModelConfigRequest,
} from '@hapi/protocol/agentModelConfig'
import type {
    AddModelCatalogModelRequest,
    ModelCallAuditResponse,
    ModelCatalogStatusResponse,
    SetModelCatalogModelsShownRequest,
    UpdateModelCatalogModelRequest,
    UpdateModelCatalogSourceRequest,
} from '@hapi/protocol/modelCatalog'
import type { BranchConversationRequest, BranchConversationResponse } from '@hapi/protocol/apiTypes'
import { MESSAGES_PAGE_MAX } from '@/lib/protocolLite'
import {
    RECONCILE_MAX_IDS,
    RECONCILE_MIN_LABELLED_ROWS,
    isFullLatestPage,
    isReconcileList,
    isReconcileManifestQuery,
    labelledRowCount,
    reconcileManifestQuery,
    rowsToFetch,
    takeReconcilePageMark,
    type ReconcileMark
} from './reconcilePage'
import { isAuthRejectionStatus } from '@/lib/authConnection'
import type {
    AttachmentMetadata,
    AbortChunkedUploadResponse,
    AuthResponse,
    InitChunkedUploadRequest,
    InitChunkedUploadResponse,
    UploadChunkResponse,
    CodexLocalSessionsResponse,
    CodexDuplicateSessionsResponse,
    CodexMergeDuplicateSessionsResponse,
    CodexDesktopScriptResponse,
    CodexDesktopSyncRequest,
    CodexDesktopStatusResponse,
    CodexArchiveSessionResponse,
    DecryptedMessage,
    ForkBoundary,
    ForkPreviewResponse,
    CodexCollaborationMode,
    CopilotAgentMode,
    FileSearchResponse,
    MachinesResponse,
    MessageContextResponse,
    MessagesResponse,
    ClaudeImportSessionsResponse,
    ClaudeLocalSessionsResponse,
    CursorImportSessionsResponse,
    CursorLocalSessionsResponse,
    OpencodeImportSessionsResponse,
    OpencodeLocalSessionsResponse,
    DshImportSessionsResponse,
    DshLocalSessionsResponse,
    PermissionMode,
    PiImportSessionsResponse,
    PiLocalSessionsResponse,
    PushSubscriptionPayload,
    PushUnsubscribePayload,
    PushVapidPublicKeyResponse,
    SlashCommandsResponse,
    SkillsResponse,
    SpawnResponse,
    VisibilityPayload,
    HapiSessionExportResponse,
    HubHealthResponse,
    SessionResponse,
    SessionContentMatchesResponse,
    SessionTitleSuggestionResponse,
    ScratchlistSessionIdsResponse,
    SessionsResponse,
    SessionContentSearchResponse
} from '@/types/api'
import type {
    AgyModelsResponse,
    AgentAvailabilityResponse,
    AgentQuotasResponse,
    CodexModelsResponse,
    CursorMigrateOutcome,
    CursorMigrateToAcpRequest,
    CursorChatStoreStatus,
    CursorModelsResponse,
    DeleteUploadResponse,
    DshModelsResponse,
    HermesModelsResponse,
    FileReadResponse,
    GitCommandResponse,
    GrokModelsResponse,
    KimiModelsResponse,
    CopilotModelsResponse,
    GrokReasoningEffortResponse,
    CopilotReasoningEffortResponse,
    KimiReasoningEffortResponse,
    ListDirectoryResponse,
    MachineListDirectoryResponse,
    MachinePathsExistsResponse,
    OpencodeModelsResponse,
    OpencodeModelVariantsResponse,
    OpencodeReasoningEffortResponse,
    PiModelsResponse,
    ClaudeModelsResponse,
    QueuedStateResponse,
    SendMessageResponse,
    ReopenSessionResponse,
    SqliteStorageUsageResponse,
    HubSettingsResponse,
    UpdateHubSettingsRequest,
    UsageQuotasResponse,
    UsageSummaryResponse,
    UploadFileResponse
} from '@hapi/protocol/apiTypes'
import { fetchThroughAuthProxy } from '@/api/authProxy'
import { FOLLOW_SESSION_REDIRECTS_HEADER } from '@hapi/protocol'
import type { AttachedJobPrimaryState, SessionReadState, SessionReadStateRequest, AgentFlavor, MessageDeliveryMode } from '@hapi/protocol'
import type { PasskeyListResponse, PasskeyBrowserStartRequest, PasskeyBrowserStartResponse, PasskeyBrowserExchangeResponse } from '@hapi/protocol'

import type { CancelMessageResponse, ForceStopResponse, SteerQueuedMessageResponse, DeliverQueuedMessageNowResponse } from '@hapi/protocol/schemas'
import type { TranscriptionMode, TranscriptionProvider, TranscriptionProviderInfo } from '@hapi/protocol/voice'

export type RetryIndeterminateMessageResponse =
    | { status: 'retried' | 'already-queued' | 'retry-unavailable'; localId: string | null }
    | { status: 'invoked'; message: DecryptedMessage }
    | { status: 'not-found' }

export type ProviderCredentialSource = 'env' | 'settings' | 'none'

export interface MaskedCredentialStatus {
    configured: boolean
    source: ProviderCredentialSource
    hint: string | null
    editable: boolean
}

export interface TranscriptionCredentialStatus {
    openai: MaskedCredentialStatus
    elevenlabs: MaskedCredentialStatus
    deepgram: MaskedCredentialStatus
    groq: MaskedCredentialStatus
    openaiCompatible: {
        configured: boolean
        source: ProviderCredentialSource
        baseUrl: string | null
        model: string | null
        baseUrlEditable: boolean
        modelEditable: boolean
        apiKey: MaskedCredentialStatus
    }
    voiceBackends: {
        elevenlabs: MaskedCredentialStatus
        geminiLive: MaskedCredentialStatus
        qwenRealtime: MaskedCredentialStatus
    }
    /** Optional: older hub versions won't send this. */
    elevenLabsMaxDurationSeconds?: {
        value: number
        source: ProviderCredentialSource
        editable: boolean
    }
}

export interface TranscriptionCredentialsUpdate {
    openai?: string | null
    elevenlabs?: string | null
    deepgram?: string | null
    groq?: string | null
    openaiCompatible?: {
        baseUrl?: string | null
        model?: string | null
        apiKey?: string | null
    }
    geminiLive?: string | null
    qwenRealtime?: string | null
    /** null resets to the hub default (1800s) */
    elevenLabsMaxDurationSeconds?: number | null
}

// Keep scoped content-search bodies comfortably below the Hub's 256 KiB
// request limit. The remaining space covers the query, limit, and JSON body
// framing; callers still get one merged result set for large visible scopes.
const CONTENT_SEARCH_SCOPE_CHUNK_BYTES = 192 * 1024

function chunkContentSearchSessionIds(sessionIds: readonly string[]): string[][] {
    if (sessionIds.length === 0) return []

    const encoder = new TextEncoder()
    const chunks: string[][] = []
    let current: string[] = []
    let currentBytes = 2 // []

    for (const sessionId of sessionIds) {
        const itemBytes = encoder.encode(JSON.stringify(sessionId)).byteLength
        const separatorBytes = current.length > 0 ? 1 : 0
        if (
            current.length > 0
            && currentBytes + separatorBytes + itemBytes > CONTENT_SEARCH_SCOPE_CHUNK_BYTES
        ) {
            chunks.push(current)
            current = []
            currentBytes = 2
        }

        current.push(sessionId)
        currentBytes += (current.length > 1 ? 1 : 0) + itemBytes
    }

    if (current.length > 0) chunks.push(current)
    return chunks
}

function mergeContentSearchResponses(
    responses: SessionContentSearchResponse[],
    limit: number
): SessionContentSearchResponse {
    const results = responses
        .flatMap(response => response.results)
        .sort((a, b) => (
            b.session.updatedAt - a.session.updatedAt
            || b.match.seq - a.match.seq
            || b.match.createdAt - a.match.createdAt
            || a.session.id.localeCompare(b.session.id)
        ))

    return {
        results: results.slice(0, limit),
        hasPotentiallyIncompleteResults: responses.some(response => response.hasPotentiallyIncompleteResults)
    }
}

type ApiClientOptions = {
    baseUrl?: string
    /** Optional dynamic transport origin resolver (OPT-26). Defaults to `endpointPool` / `baseUrl`. */
    getTransportOrigin?: () => string | null
    /** Optional EndpointPool for resolving active transport origin and reporting failures (OPT-26). */
    endpointPool?: EndpointPool | null
    getToken?: () => string | null
    onUnauthorized?: (options?: { keepalive?: boolean }) => Promise<string | null>
}

type ErrorPayload = {
    error?: unknown
    code?: unknown
}

/**
 * The sentence `request()` throws when the token was rejected and a refresh did
 * not bring one back. Not an `ApiError` on purpose — no status, no body, nothing
 * a caller could retry — but a caller that has words for it can tell it apart by
 * this constant rather than by matching a string of its own (2026-12-11 audit,
 * C15: a page showed this English sentence under a Chinese dialog).
 */
export const SESSION_EXPIRED_MESSAGE = 'Session expired. Please sign in again.'

function parseErrorCode(bodyText: string): string | undefined {
    try {
        const parsed = JSON.parse(bodyText) as ErrorPayload
        if (typeof parsed.code === 'string') return parsed.code
        if (typeof parsed.error === 'string') return parsed.error
        return undefined
    } catch {
        return undefined
    }
}

function parseErrorDisplay(bodyText: string): string | undefined {
    try {
        const parsed = JSON.parse(bodyText) as ErrorPayload
        if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) return parsed.error
        return undefined
    } catch {
        return undefined
    }
}

/**
 * User-facing message for a failed API call: unwrap the hub's human error
 * string instead of leaking the raw `HTTP <status>: <body>` envelope.
 */
export function apiErrorMessage(error: unknown, fallback: string): string {
    if (!(error instanceof ApiError)) {
        return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback
    }
    return parseErrorDisplay(error.body ?? '') ?? error.code?.trim() ?? fallback
}

export class ApiError extends Error {
    status: number
    code?: string
    body?: string

    constructor(message: string, status: number, code?: string, body?: string) {
        super(message)
        this.name = 'ApiError'
        this.status = status
        this.code = code
        this.body = body
    }
}

/**
 * The page stopped waiting for the hub's answer to a request that changes something. Whether the hub
 * had done the thing by then is not known: it may have, and what it says of it still arrives.
 */
export class ApiTimeoutError extends Error {
    readonly timedOut = true

    constructor(readonly method: string, readonly timeoutMs: number) {
        super(`No answer from the hub within ${Math.round(timeoutMs / 1000)}s: ${method}`)
        this.name = 'ApiTimeoutError'
    }
}

/**
 * How long the page waits for one session's restart (`POST /api/sessions/:id/restart`): the hub ends the
 * process and opens the session again before it answers, which is the RPC it waits 30 s for
 * (`DEFAULT_RPC_TIMEOUT_MS`, `shared/src/rpcMethods.ts`) plus the 15 s it gives the new process to say it came
 * (`restartConfig.processCameMs`, `hub/src/sync/syncEngine.ts`). A hub that never answers is then an error the
 * dialog can say, rather than a confirm stuck on "Starting…" with both of its buttons disabled (2026-12-11 audit).
 */
export const SESSION_RESTART_REQUEST_TIMEOUT_MS = 45_000

/**
 * How long the page waits for the hub's answer to a request that changes something. An answer lost
 * on the way would otherwise leave the request hanging until the browser gave up on the connection,
 * with the row it took away gone and nothing said. Most of what the hub asks of a CLI it waits 30s
 * for itself, and answers with a reason when that runs out.
 */
export const WRITE_REQUEST_TIMEOUT_MS = 30_000

/**
 * How long the page waits for the hub's answer to a model picked for a session
 * (`setModel`). Longer than an ordinary write, by the hub's own longest ordinary
 * path for it: first up to 4 s for the session's process to say what it can do
 * with the hub's model catalog (`SyncEngine.CAPABILITY_WAIT_MS`, in
 * `hub/src/sync/syncEngine.ts`; only a process that has not said yet is waited
 * for), then the SetSessionConfig RPC the hub waits 30 s for
 * (`DEFAULT_RPC_TIMEOUT_MS`, in `shared/src/rpcMethods.ts`). The session's process
 * answers once it has taken the plan in — it does not wait for the Claude Code
 * restart that the next prompt starts — so only a process that is slow to answer at
 * all takes the hub past 30 s; when it does, a page that had given up at the
 * ordinary 30 s said "no answer" of a switch that landed a moment later. The two numbers are mirrored here: change
 * them together. (`setModelReasoningEffort` and `setEffort` are not picks and keep
 * the ordinary timeout.)
 */
export const MODEL_SWITCH_TIMEOUT_MS = 40_000

/**
 * Default timeout for read requests (GET / HEAD). Prevents half-open or stalled connections
 * from hanging indefinitely; callers streaming or downloading large exports may pass `timeoutMs: null`.
 */
export const READ_REQUEST_TIMEOUT_MS = 25_000

/**
 * Minimum hidden duration before returning to foreground triggers a sweep of in-flight
 * read requests whose wall-clock deadline expired while OS sleep froze `setTimeout`.
 */
export const SLEEP_WAKE_CLEANUP_THRESHOLD_MS = 15_000

/**
 * Default timeout for generated inline media (`GET /api/sessions/:id/generated-images/:id`).
 * Prevents half-open or stalled CLI RPC transfers from hanging indefinitely on weak networks.
 */
export const GENERATED_IMAGE_TIMEOUT_MS = 25_000

export type GeneratedImageRequestOptions = {
    signal?: AbortSignal
    timeoutMs?: number | null
}

export type RequestSignalOptions = {
    signal?: AbortSignal
    timeoutMs?: number | null
}

/**
 * What a request is sent with: what fetch takes, and `timeoutMs`, how long to wait for the answer
 * in place of `WRITE_REQUEST_TIMEOUT_MS` / `READ_REQUEST_TIMEOUT_MS` — `null` to wait for as long
 * as it takes, for what may legitimately take longer: a body still on its way up, a large export,
 * or a process to start.
 */
export type ApiRequestInit = RequestInit & {
    timeoutMs?: number | null
    /**
     * What to answer when the hub replies `304 Not Modified` — the bytes the
     * caller already holds, since a `304` carries none — and, by being present,
     * what makes this read *conditional*: the `ETag` of this identity's last
     * answer on this path goes out as `If-None-Match`.
     *
     * Both halves are one switch on purpose. A `304` is only honest for a caller
     * that can produce the bytes, and this hub puts weak validators on several
     * read routes (`/api/sessions`, `/api/sessions/:id`, `/api/machines`, …): a
     * client that asked without being able to answer would turn a read into
     * `undefined` at the call site. Callers that say nothing here keep the
     * unconditional read they have always had.
     *
     * Which bytes a `304` means is the caller's call, and it must be the bytes
     * the page *currently* holds — not a snapshot taken when the validator was
     * minted. The hub's `304` says its own projection is unchanged; it says
     * nothing about SSE patches this page applied since, and re-answering with
     * the older snapshot would put back rows SSE has since removed.
     */
    onNotModified?: () => unknown
}

/**
 * One remembered validator: the `ETag` the hub answered with, the bytes it
 * stood for, and the identity that obtained it.
 *
 * Kept per request path, in one small map (only reads that opted in by passing
 * `onNotModified` are ever stored). Everything a `304` needs is here, because a
 * `304` carries none of it.
 */
type ConditionalRead = {
    /** Who presented this validator; nothing of it may outlive that identity. */
    identity: string
    /** The hub's weak validator, verbatim (`W/"…"`). */
    etag: string
    /** The body the hub called current at that `ETag`. */
    body: unknown
}

type Wait = {
    /** The signal the request goes out with; none when there is nothing to abort it for. */
    signal?: AbortSignal
    /** Whether the wait ran out: the request is over for this page, whatever the hub goes on to do. */
    gaveUp: () => boolean
    /** Ends the watch: the answer came, or the caller took the request back. */
    stopWaiting: () => void
}

const NOTHING_TO_STOP: Wait = { gaveUp: () => false, stopWaiting: () => {} }

type TrackedReadWait = {
    startedAt: number
    waitMs: number
    expireNow: () => void
}

const inFlightReadWaits = new Set<TrackedReadWait>()
let pageHiddenAt: number | null = null
let sleepWakeListenerInstalled = false

function reapExpiredReadWaits(now: number): void {
    for (const entry of [...inFlightReadWaits]) {
        if (now - entry.startedAt >= entry.waitMs) {
            entry.expireNow()
        }
    }
}

function handleDocumentVisibilityForReadWaits(): void {
    if (typeof document === 'undefined') return
    if (document.visibilityState === 'hidden') {
        if (pageHiddenAt === null) {
            pageHiddenAt = Date.now()
        }
        return
    }
    if (document.visibilityState === 'visible' && pageHiddenAt !== null) {
        const hiddenMs = Date.now() - pageHiddenAt
        pageHiddenAt = null
        if (hiddenMs >= SLEEP_WAKE_CLEANUP_THRESHOLD_MS) {
            reapExpiredReadWaits(Date.now())
        }
    }
}

function ensureSleepWakeListener(): void {
    if (sleepWakeListenerInstalled || typeof document === 'undefined') return
    sleepWakeListenerInstalled = true
    if (document.visibilityState === 'hidden') {
        pageHiddenAt = Date.now()
    }
    document.addEventListener('visibilitychange', handleDocumentVisibilityForReadWaits)
}

/**
 * Watches one request's wait for its answer. With no wait and no signal of the caller's the request
 * goes out as it is; with both, it goes out with a signal that aborts when either does, with the
 * reason of the one that did — the caller's cancel stays a cancel, and the wait running out is known
 * here as that. (`AbortSignal.any` is not in every browser the page runs in.)
 */
function beginWait(
    callerSignal: AbortSignal | null | undefined,
    waitMs: number | null,
    trackSleepExpiry: boolean = false
): Wait {
    if (waitMs === null) return callerSignal ? { ...NOTHING_TO_STOP, signal: callerSignal } : NOTHING_TO_STOP
    const own = new AbortController()
    let gaveUp = false
    let tracked: TrackedReadWait | undefined
    const triggerTimeout = () => {
        if (timer !== undefined) {
            clearTimeout(timer)
            timer = undefined
        }
        if (tracked) {
            inFlightReadWaits.delete(tracked)
            tracked = undefined
        }
        if (gaveUp) return
        gaveUp = true
        // What `AbortSignal.timeout()` rejects with too: a request the page gave up on tells apart from one it cancelled.
        own.abort(new DOMException('No answer in time', 'TimeoutError'))
    }
    let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(triggerTimeout, waitMs)
    if (trackSleepExpiry) {
        ensureSleepWakeListener()
        tracked = {
            startedAt: Date.now(),
            waitMs,
            expireNow: triggerTimeout
        }
        inFlightReadWaits.add(tracked)
    }
    const stopWaiting = () => {
        if (timer !== undefined) clearTimeout(timer)
        timer = undefined
        if (tracked) {
            inFlightReadWaits.delete(tracked)
            tracked = undefined
        }
    }
    if (!callerSignal) return { signal: own.signal, gaveUp: () => gaveUp, stopWaiting }
    const either = new AbortController()
    const onCallerAbort = () => either.abort(callerSignal.reason)
    const onOwnAbort = () => either.abort(own.signal.reason)
    // A signal aborted already does not say so again: the request is not to go out at all.
    if (callerSignal.aborted) onCallerAbort()
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    own.signal.addEventListener('abort', onOwnAbort, { once: true })
    return {
        signal: either.signal,
        gaveUp: () => gaveUp,
        stopWaiting: () => {
            stopWaiting()
            callerSignal.removeEventListener('abort', onCallerAbort)
            own.signal.removeEventListener('abort', onOwnAbort)
        },
    }
}

/** Conversation rows a short latest page must contain before the hub stops widening it. */
export const FIRST_PAINT_MIN_CONVERSATION = 1

/**
 * How long a page started on the tap (first page or reconcile's fingerprint list) waits for the
 * session to ask for it. This is the least it waits, and all it waits on a line that answers
 * quickly.
 */
export const PREFETCHED_PAGE_TTL_MS = 5_000
/**
 * The most it waits, however slow the line showed itself to be: a page read half a minute ago
 * is not the conversation as it is now.
 */
export const PREFETCHED_PAGE_TTL_MAX_MS = 30_000
/**
 * How many times the line's recent page time a page started on the tap waits for its reader.
 * The list that leaves next to the first page is asked for once that page has landed: on a
 * line where a page takes six seconds the list was dropped after five and read twice
 * (measured: it came at 452 ms, the first page at 6 s, and the list was asked for again at
 * 6.04 s). Four leaves room for a first page slower than the line's average.
 */
export const PREFETCHED_PAGE_TTL_PAGE_TIMES = 4
/** How much the latest page counts against the ones before it in the line's recent page time. */
const PAGE_TIME_EWMA_ALPHA = 0.5

/**
 * A request the page cut on purpose, because something took its place before the answer
 * came: another request for the same page, a newer sync of the window, a new tap. Not a
 * line that failed and not a page that timed out.
 */
export class SupersededRequestError extends Error {
    readonly superseded = true

    constructor(what: string) {
        super(what)
        this.name = 'SupersededRequestError'
    }
}

export type MessagesPageOptions = {
    beforeSeq?: number | null
    beforeAt?: number | null
    afterSeq?: number | null
    afterAt?: number | null
    untilSeq?: number | null
    untilAt?: number | null
    epoch?: number | null
    limit?: number
    /** Latest pages only: the hub widens the page to the full size when
     *  fewer than this many conversation rows are in it (tool-only tail).
     *  Short latest pages ask for one conversation row unless told otherwise. */
    minConversation?: number
    /** When true, appends `previewMode=1` so collapsible tool/thinking payloads
     *  are truncated on first paint and expanded on demand via `getMessage`. */
    previewMode?: boolean
}

// Speculative pages are a small in-memory handoff, never durable history.
// The normal (shorter, adaptive) tap TTL still applies once promoted.
export const WARM_PAGE_TTL_MS = 30_000
export const MAX_WARM_PAGES = WARM_BUDGET.perScope
const MAX_WARM_PAGE_BYTES = WARM_BUDGET.perWindowBytes
const WARM_PAGE_BUDGET = WARM_BUDGET.totalBytes

type PrefetchedPage = {
    sessionId: string
    /** A tap takes ownership and detaches the scheduler's cancellation. */
    warm?: { version: string; bytes: number; detach: () => void }
    warmExpiresAt?: number
    headersArrived?: () => boolean
    stillRelevant?: () => boolean
    isCurrent: () => boolean
    /** The query the page answers, the client's own `withRowHashes` included. */
    query: string
    at: number
    response: Promise<MessagesResponse>
    /** Cuts the request. */
    abort: (reason: unknown) => void
}

/** A page answered as its fingerprint list (`page.rowHashes`). */
type ListResponse = MessagesResponse & { page: { rowHashes: NonNullable<MessagesResponse['page']['rowHashes']> } }

/** What a restart of one session asks of the hub (`POST /api/sessions/:id/restart`). */
export type SessionRestartRequest = {
    /** Restart even if a turn is in flight: the turn is interrupted. */
    includeBusy?: boolean
    /** The permission mode the restarted process comes back in. */
    permissionMode?: PermissionMode
}

/** What a restart of one session came to: restarted, or left alone with the hub's reason. */
export type SessionRestartResponse = {
    ok: boolean
    outcome: 'restarted' | 'skipped' | 'failed'
    reason?: string
    code?: string
    ms?: number
    beforeHostPid?: number
    afterHostPid?: number
}

/** One session of a restart-all run, as the run reports it. */
export type SessionRestartRunResult = {
    sessionId: string
    machineId: string
    flavor: string
    status: 'queued' | 'ending' | 'resuming' | 'restarted' | 'skipped' | 'failed'
    /** The hub's own words for a skip or a failure; its `code` is what the page can say in its language. */
    reason?: string
    code?: string
    ms?: number
    beforeHostPid?: number
    afterHostPid?: number
}

/** A restart of many sessions, run in the hub's own process. `state === 'running'` is the one to keep watching. */
export type SessionRestartRun = {
    runId: string
    state: 'running' | 'done' | 'cancelled' | 'timed_out'
    total: number
    done: number
    startedAt: number
    finishedAt?: number
    results: SessionRestartRunResult[]
}

function isSessionRestartRun(value: unknown): value is SessionRestartRun {
    if (value === null || typeof value !== 'object') return false
    const run = value as Partial<SessionRestartRun>
    return typeof run.runId === 'string'
        && typeof run.state === 'string'
        && typeof run.total === 'number'
        && typeof run.done === 'number'
        && Array.isArray(run.results)
}

/**
 * The run a `410 Gone` (`run_expired`) carries: how it ended, with the
 * per-session results.
 *
 * A run is kept for a while after it ends and then dropped (`RESTART_RUNS_KEPT`,
 * `RESTART_RUN_KEEP_MS` in the hub), and a hub started again forgets every run
 * it had. A page polling one of those used to get a `404`, which cannot be told
 * apart from "this id never existed": it retried for half a minute and then said
 * it could not see a run that had been over for an hour, with none of the
 * per-session results it was promised (2026-12-11 audit, R2-01). The tombstone
 * is the hub saying "this run ended, here is what came of it".
 *
 * `null` for anything that is not that answer — including the `404`, which is a
 * run this hub never knew (a stray id, another hub's page).
 */
export function expiredSessionRestartRun(error: unknown): SessionRestartRun | null {
    if (!(error instanceof ApiError) || error.status !== 410) return null
    try {
        const parsed = JSON.parse(error.body ?? '') as { run?: unknown }
        return isSessionRestartRun(parsed.run) ? parsed.run : null
    } catch {
        return null
    }
}

/** What a restart-all asks of the hub: everything it would restart, or only these machines / sessions. */
export type SessionRestartAllRequest = {
    machineIds?: string[]
    sessionIds?: string[]
    includeBusy?: boolean
    /** Answer the plan and start nothing. */
    dryRun?: boolean
}

/**
 * What a restart-all would do, as the hub's own plan counts it: `queued` is the
 * number of sessions a run would actually restart, and `byReason` says why the
 * rest are left alone. A page that showed the count of *online* sessions instead
 * promised a restart for every one of them, while the plan was leaving most of
 * them alone (2026-12-11 audit, R-14/C5).
 */
export type SessionRestartPlanCounts = {
    total: number
    queued: number
    skipped: number
    byReason: Record<string, number>
    /**
     * Of `queued`, how many sessions still show a `running` background job whose
     * supervisor stopped reporting. Nothing is under way — the session is
     * restarted — but a restart does not clear that meter, and the confirm says so
     * rather than promising a clean sheet (2026-12-11 audit, I-4).
     *
     * Optional: a hub from before the field cannot say, and a page that read a
     * missing number as zero would claim there is nothing to say.
     */
    staleJobs?: number
    /**
     * The records behind `staleJobs`, when the hub names them: one entry per session, enough for `clear-stale` to
     * remove exactly what the confirm showed. It rides on the counts rather than in a second field because the confirm
     * reads one answer — the same dry run — and a page holding the count without the records could only say "there is
     * no way to clear this" (2026-12-11 audit, I-4).
     */
    staleMeters?: SessionRestartStaleJob[]
}

/**
 * The record `POST /api/sessions/:id/jobs/:key/clear-stale` is asked to remove, as the page was shown it: the key in the
 * path and the generation, start and heartbeat in the body. The hub compares all four with the row it holds and answers
 * `409 job_changed` rather than removing a record nobody confirmed — a key reused by a newer run, or a heartbeat that
 * moved on, is a different record (2026-12-11 audit, I-4).
 */
export type SessionJobObservation = {
    key: string
    runId?: string
    startedAt: number
    heartbeatAt: number
}

/**
 * One background-job meter a restart plan names as stale: its session's `session_jobs` row still says `running` while
 * the supervisor that owns it stopped reporting. Nothing is under way — the restart is not held back by it — but a
 * restart does not clear it either, so the confirm offers to, and the offer needs the whole record rather than a count
 * (2026-12-11 audit, I-4).
 */
export type SessionRestartStaleJob = {
    sessionId: string
    /** The job's key, as `clear-stale` takes it in its path. */
    jobKey: string
    /**
     * The generation the key belongs to. Absent when the row was written without one (`StaleJobMeter.runId` is
     * optional): the clear then names none, and a hub that does have a generation refuses a caller that has none
     * (`job_changed`) rather than removing another run's meter.
     */
    runId?: string
    startedAt: number
    heartbeatAt: number
}

function stringOrNull(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null
}

function finiteOrNull(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * The stale meters a dry run's `plan` names, read from `decisions[].staleJob` — the records behind the `jobStale`
 * decisions. Read defensively: a hub from before the field cannot say, and one malformed row must not cost the confirm
 * the entries it can read. An empty list is the ordinary answer for a hub whose meters are all live.
 */
export function staleJobMetersOf(plan: unknown): SessionRestartStaleJob[] {
    if (plan === null || typeof plan !== 'object') return []
    const decisions = (plan as { decisions?: unknown }).decisions
    if (!Array.isArray(decisions)) return []
    const meters: SessionRestartStaleJob[] = []
    for (const decision of decisions) {
        if (decision === null || typeof decision !== 'object') continue
        const row = decision as { sessionId?: unknown; staleJob?: unknown }
        const sessionId = stringOrNull(row.sessionId)
        if (sessionId === null || row.staleJob === null || typeof row.staleJob !== 'object') continue
        const job = row.staleJob as { key?: unknown; jobKey?: unknown; runId?: unknown; startedAt?: unknown; heartbeatAt?: unknown }
        const jobKey = stringOrNull(job.key) ?? stringOrNull(job.jobKey)
        const startedAt = finiteOrNull(job.startedAt)
        const heartbeatAt = finiteOrNull(job.heartbeatAt)
        // A generation the hub did not write is absent, not empty; one it wrote wrong is a record this page will not
        // claim to be able to clear.
        const runId = job.runId === undefined ? undefined : stringOrNull(job.runId)
        if (jobKey === null || runId === null || startedAt === null || heartbeatAt === null) continue
        meters.push({ sessionId, jobKey, ...(runId === undefined ? {} : { runId }), startedAt, heartbeatAt })
    }
    return meters
}

/** The hub's answer to a restart-all that started: the run to watch. */
export type SessionRestartRunStarted = {
    runId: string
    status: 'queued' | 'running'
}

export class ApiClient {
    readonly hubClock = new HubClock()
    private token: string
    /** Logical Hub origin: anchors credentials, ReadStateScope, and QueryCache identity. */
    private readonly baseUrl: string | null
    private readonly getTransportOriginFn: (() => string | null) | null
    private readonly endpointPool: EndpointPool | null
    private readonly getToken: (() => string | null) | null
    private readonly onUnauthorized: ((options?: { keepalive?: boolean }) => Promise<string | null>) | null
    /**
     * Validators this client may present on a read (`If-None-Match`), by request
     * path — the paths whose callers pass `onNotModified`, nothing else.
     */
    private readonly conditionalReads = new Map<string, ConditionalRead>()
    /** The identity the entries in `conditionalReads` belong to; see `noteConditionalIdentity`. */
    private conditionalIdentity: string | null = null
    /** The token `conditionalIdentity` was derived from — decoding a JWT per poll is waste. */
    private conditionalIdentityToken: string | null | undefined = undefined
    /** Pages started before anything asked for them (`prefetchMessages`,
     *  `prefetchReconcileManifest`), by session and query: the first page and
     *  the reconcile's fingerprint list of one open are in flight together. */
    private readonly prefetchedPages = new Map<string, PrefetchedPage>()
    /**
     * How long a page of messages took to come, lately: an average over the pages that landed,
     * the latest counting most. Null until the first one lands. Read by `prefetchedPageTtlMs`.
     */
    private pageTimeEwma: number | null = null

    constructor(token: string, options?: ApiClientOptions) {
        this.token = token
        this.baseUrl = options?.baseUrl ?? null
        this.getTransportOriginFn = options?.getTransportOrigin ?? null
        this.endpointPool = options?.endpointPool ?? null
        this.getToken = options?.getToken ?? null
        this.onUnauthorized = options?.onUnauthorized ?? null
    }

    private static prefetchedKey(sessionId: string, query: string): string {
        return `${sessionId}?${query}`
    }

    private resolvePool(): EndpointPool | null {
        if (this.endpointPool) {
            return this.endpointPool
        }
        if (this.baseUrl) {
            return getConfiguredEndpointPool(this.baseUrl)
        }
        return null
    }

    /** Returns the logical Hub origin bound to credentials and cache scopes. */
    getLogicalHubOrigin(): string | null {
        return this.baseUrl
    }

    /** Returns the active transport origin used for outgoing HTTP requests. */
    getActiveTransportOrigin(): string | null {
        if (this.getTransportOriginFn) {
            return this.getTransportOriginFn() ?? this.baseUrl
        }
        const pool = this.resolvePool()
        if (pool) {
            return pool.getActiveOrigin()
        }
        return this.baseUrl
    }

    private noteTransportResponse(origin: string | null, status: number): void {
        const pool = this.resolvePool()
        if (!pool) return
        if (isTransportFailureStatus(status)) {
            pool.reportFailure(origin ?? undefined, new ApiError(`HTTP ${status}`, status))
        } else {
            pool.reportSuccess(origin ?? undefined)
        }
    }

    private noteTransportError(origin: string | null, error: unknown): void {
        const pool = this.resolvePool()
        if (!pool) return
        pool.reportFailure(origin ?? undefined, error)
    }

    /**
     * Notes with the endpoint pool what a failed request's answer says of the
     * origin it came through: the whole of what that request tells the pool,
     * told once. A 5xx the hub answers with its error body (`{ error, code? }`,
     * as when it cannot say what state the model list is in) is the hub up and
     * answering: the origin carried the answer, and it is a success of the
     * transport, not a failure. The settings page asks for that state every 5
     * s, and three of those answers in a row must not move the page to another
     * entry, and back, re-opening both event streams with each move. A 5xx with
     * any other body (a proxy's page, or nothing) is the origin failing, as
     * before. The answer is the error the caller gets either way. The two blob
     * readers, which do not go through `request`, tell it the same way from the
     * body of a 5xx: a session whose machine is offline is answered 503 for
     * each of its generated images.
     */
    private noteFailedAnswer(origin: string | null, status: number, body: string): void {
        if (isTransportFailureStatus(status) && parseErrorDisplay(body) !== undefined) {
            this.resolvePool()?.reportSuccess(origin ?? undefined)
            return
        }
        this.noteTransportResponse(origin, status)
    }

    /**
     * Records the hub clock an answer carried in its header — `true` when the
     * answer carried a readable one.
     *
     * The answer to "what time is it on the hub" rides the header rather than the
     * body because a `304` has no body: the three list surfaces emit it on both
     * `200` and `304` (`hubClockHeaders`), and the CORS `exposeHeaders` lets this
     * origin read it. Every other route sends nothing here, and an answer without
     * it is not a sample — `HubClock.now()` then keeps ageing the last real one
     * (or, with none at all, answers with the device clock, as before).
     *
     * The order was reserved before the request went out, so a `304` to an older
     * in-flight read is dropped by `HubClock.observe` instead of replacing a
     * newer sample with a smaller instant — the sample is never moved *back* to a
     * time the hub has already passed.
     */
    private observeHubClockHeader(value: string | null, order: number): boolean {
        const epoch = parseHubClockHeader(value)
        if (epoch === undefined) return false
        this.hubClock.observe(epoch, order)
        return true
    }

    /**
     * The body's `serverTime`, for hubs that predate the header. Header first:
     * the two describe the same instant, and the header is the one that survives
     * a `304`.
     *
     * Nothing is sampled from a body that has no numeric `serverTime` — most
     * answers, and every answer whose shape this client does not own.
     */
    private observeHubClockBody(payload: unknown, order: number): void {
        if (payload === null || typeof payload !== 'object') return
        const serverTime = (payload as { serverTime?: unknown }).serverTime
        if (typeof serverTime !== 'number' || !Number.isFinite(serverTime)) return
        this.hubClock.observe(serverTime, order)
    }

    /**
     * The identity a remembered validator is bound to: the hub it was read from,
     * the tenant the token names (`ns`), and the token itself.
     *
     * A validator is only meaningful for the caller that obtained it, so the
     * identity is stored beside every entry and this map is dropped whole the
     * moment it changes. Presenting `A`'s `If-None-Match` as `B` would invite a
     * `304` that tells `B` its own stale bytes are current — the hub cannot know
     * which of the two showed up.
     *
     * A refresh that rotates the token is an identity change here too. That is
     * the safe direction (one full body after a refresh), and the entry comes
     * back with the first answer the new token earns.
     */
    private noteConditionalIdentity(token: string | null): string {
        if (this.conditionalIdentity !== null && this.conditionalIdentityToken === token) {
            return this.conditionalIdentity
        }
        const namespace = token ? decodeJwtClaims(token).ns : 'default'
        const identity = `${this.baseUrl ?? ''}\u0000${namespace}\u0000${token ?? ''}`
        if (this.conditionalIdentity !== null && this.conditionalIdentity !== identity) {
            this.conditionalReads.clear()
        }
        this.conditionalIdentity = identity
        this.conditionalIdentityToken = token
        return identity
    }

    /** The validator this identity may present on `key` — never one another identity earned. */
    private rememberedValidator(key: string, identity: string): string | null {
        const entry = this.conditionalReads.get(key)
        if (!entry) return null
        if (entry.identity !== identity) {
            this.conditionalReads.delete(key)
            return null
        }
        return entry.etag
    }

    /**
     * Keeps what a `200` says is current, so the next read of the same path can
     * ask "still?" instead of paying for the body again.
     *
     * An answer without a validator (a hub older than these routes' ETag work, or
     * something in front that strips the header) keeps nothing: the next read
     * goes out unconditional rather than guessing at a validator.
     */
    private rememberConditionalAnswer(key: string, identity: string, etag: string | null, body: unknown): void {
        if (!etag) {
            this.conditionalReads.delete(key)
            return
        }
        this.conditionalReads.set(key, { identity, etag, body })
    }

    /**
     * The bytes a `304` stands for. The one place that is decided.
     *
     * The caller's current bytes win, always — see `ApiRequestInit.onNotModified`:
     * a `304` says the hub's projection is unchanged, not that this page has not
     * patched it since. The body remembered at the last `200` is the fallback for
     * a caller whose own cache is gone, and answering with it is still better than
     * dropping rows on the floor.
     *
     * With neither, the validator is forgotten and the answer is `undefined` — the
     * same answer this route gave before any of this existed — so the next read
     * goes out unconditional and brings real bytes instead of `304`-ing forever on
     * a body this client no longer has.
     */
    private answerNotModified<T>(args: {
        key: string
        identity: string
        /** The validator the hub repeated on the `304`; the remembered one stands in if it is bare. */
        etag: string | null
        onNotModified?: () => unknown
    }): T {
        const entry = this.conditionalReads.get(args.key)
        const held = entry && entry.identity === args.identity ? entry : undefined
        const produced = args.onNotModified?.()
        const body = produced !== undefined ? produced : held?.body
        if (body === undefined) {
            this.conditionalReads.delete(args.key)
            return undefined as T
        }
        const etag = args.etag ?? held?.etag
        if (etag) {
            // The bytes the page holds *now* become the remembered ones: a later `304` that has to fall
            // back must not reach past them to the rows this client saw before the patch.
            this.conditionalReads.set(args.key, { identity: args.identity, etag, body })
        }
        return body as T
    }

    private buildUrl(path: string, transportOrigin?: string | null): string {
        const origin = transportOrigin !== undefined ? transportOrigin : this.getActiveTransportOrigin()
        if (!origin) {
            return path
        }
        try {
            return new URL(path, origin).toString()
        } catch {
            return path
        }
    }

    private async request<T>(
        path: string,
        init?: ApiRequestInit & { onHeaders?: () => void },
        attempt: number = 0,
        overrideToken?: string | null
    ): Promise<T> {
        // `timeoutMs` is for this method and not for fetch; `onNotModified` is the caller's own answer to a
        // `304` and never goes on the wire — it is read below to decide, with the method, whether this read may
        // go out conditional at all.
        const { timeoutMs, signal, onNotModified, onHeaders, ...rest } = init ?? {}
        const method = (rest.method ?? 'GET').toUpperCase()
        const changesSomething = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE'
        const waitMs = timeoutMs !== undefined
            ? timeoutMs
            : changesSomething
                ? WRITE_REQUEST_TIMEOUT_MS
                : READ_REQUEST_TIMEOUT_MS
        const headers = new Headers(rest.headers)
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = overrideToken !== undefined
            ? (overrideToken ?? (liveToken ?? this.token))
            : (liveToken ?? this.token)
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        // The session route rebinds to a survivor's id (getMergedSessionRedirectId).
        headers.set(FOLLOW_SESSION_REDIRECTS_HEADER, '1')
        if (rest.body !== undefined && !(rest.body instanceof FormData) && !headers.has('content-type')) {
            headers.set('content-type', 'application/json')
        }

        const requestOrigin = this.getActiveTransportOrigin()
        // A conditional read is one whose caller said what a `304` means (`onNotModified`): only then may the
        // hub be asked "still?". Every other request goes out unconditional, even on routes that carry a
        // validator — a caller that cannot produce the bytes must never be answered without them.
        // `HEAD` is conditional like `GET`; the hub only ever answers `304` to those two.
        const conditionalKey = `${method} ${path}`
        const conditional = !changesSomething && typeof onNotModified === 'function'
        // Asked of every request, not only conditional ones: an identity that changed must drop what the old one
        // held even when the first request after the change is a write, or the drop would wait for the next poll.
        const identity = this.noteConditionalIdentity(authToken ?? null)
        if (conditional && !headers.has('if-none-match')) {
            const validator = this.rememberedValidator(conditionalKey, identity)
            if (validator) {
                headers.set('if-none-match', validator)
            }
        }
        // The wait covers the answer's body too: headers that arrive and a body that does not is no answer.
        const wait = beginWait(signal, waitMs, !changesSomething)
        // Set once a failed answer was noted with its status. The pool hears of a failed request once, from the answer: the
        // error thrown for that answer says nothing the status has not said, and told again it made one request two failures.
        let failureNoted = false
        try {
            // The clock order is reserved before the request goes out, so two overlapping reads are ordered by
            // start: a `304` to the older one cannot land on top of a newer sample (the rule `HubClock.observe`
            // enforces against the order it is handed).
            const clockOrder = this.hubClock.beginSample()
            const res = await fetchThroughAuthProxy(this.buildUrl(path, requestOrigin), {
                ...rest,
                headers,
                ...(wait.signal ? { signal: wait.signal } : {})
            })
            onHeaders?.()
            // Sampled before any status branch, because a `304` is where the header matters most: it has no body,
            // so the header is the only clock it carries, and a client that sampled bodies alone would age the
            // hub's verdicts from the last full body it saw. `200` samples here too; a route without the header
            // (most of them) is not a sample at all.
            const sampledFromHeader = this.observeHubClockHeader(res.headers.get(HUB_CLOCK_HEADER), clockOrder)
            if (res.status === 304) {
                // An answer, not a failure — and deliberately not routed through the `!res.ok` branch below, which
                // would throw `HTTP 304` at a caller that asked for a conditional read and got exactly what it asked
                // for. The body is the caller's to produce (`onNotModified`); the bytes this client remembered at the
                // last `200` stand in when the caller's own cache is gone (`answerNotModified`).
                this.noteTransportResponse(requestOrigin, res.status)
                return this.answerNotModified<T>({
                    key: conditionalKey,
                    identity,
                    etag: res.headers.get('etag'),
                    onNotModified
                })
            }
            if (res.status === 401) {
                this.noteTransportResponse(requestOrigin, res.status)
                wait.stopWaiting()
                if (attempt === 0 && this.onUnauthorized) {
                    const refreshed = await this.onUnauthorized(rest.keepalive ? { keepalive: true } : undefined)
                    if (refreshed) {
                        this.token = refreshed
                        return await this.request<T>(path, init, attempt + 1, refreshed)
                    }
                }
                throw new Error(SESSION_EXPIRED_MESSAGE)
            }

            if (!res.ok) {
                const body = await res.text().catch(() => '')
                this.noteFailedAnswer(requestOrigin, res.status, body)
                failureNoted = true
                const code = parseErrorCode(body)
                throw new ApiError(
                    `HTTP ${res.status} ${res.statusText}: ${body}`,
                    res.status,
                    code,
                    body || undefined
                )
            }

            this.noteTransportResponse(requestOrigin, res.status)
            const payload = await res.json() as T
            // The header wins when both are there: it is the clock of *this* answer, and the only one a `304` has.
            // The body's `serverTime` stays readable for one reason — a hub older than the header still answers it,
            // and those hubs are why `HubClock.now()` has a fallback at all.
            if (!sampledFromHeader) this.observeHubClockBody(payload, clockOrder)
            // What this answer says is current, kept for the next conditional read of the same path. Only reads
            // that opted in (`onNotModified`) are remembered: the validator of a one-shot read is dead weight.
            if (conditional) this.rememberConditionalAnswer(conditionalKey, identity, res.headers.get('etag'), payload)
            return payload
        } catch (error) {
            // A browser rejects an aborted fetch with its own AbortError; the wait running out is told apart here.
            const thrown = wait.gaveUp() ? new ApiTimeoutError(method, waitMs as number) : error
            // The failed answer was noted with its status. An answer whose status came and whose body did not was not: that
            // is the failure counted here, as a request the line did not carry is.
            if (!failureNoted) this.noteTransportError(requestOrigin, thrown)
            throw thrown
        } finally {
            wait.stopWaiting()
        }
    }

    async authenticate(
        auth: { initData: string } | { accessToken: string } | { passkeySession: string },
        options?: { signal?: AbortSignal; keepalive?: boolean }
    ): Promise<AuthResponse> {
        const requestOrigin = this.getActiveTransportOrigin()
        let res: Response
        try {
            res = await fetchThroughAuthProxy(this.buildUrl('/api/auth', requestOrigin), {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(auth),
                ...(options?.signal ? { signal: options.signal } : {}),
                ...(options?.keepalive ? { keepalive: true } : {})
            })
        } catch (error) {
            this.noteTransportError(requestOrigin, error)
            throw error
        }
        this.noteTransportResponse(requestOrigin, res.status)

        if (!res.ok) {
            let body: string
            try { body = await res.text() }
            catch (error) {
                // Headers already establish a transient server failure. A partial
                // credential rejection must still remain retryable.
                if (!isAuthRejectionStatus(res.status)) {
                    throw new ApiError(`Auth failed: HTTP ${res.status} ${res.statusText}`, res.status)
                }
                throw error
            }
            const code = parseErrorCode(body)
            const detail = body ? `: ${body}` : ''
            throw new ApiError(`Auth failed: HTTP ${res.status} ${res.statusText}${detail}`, res.status, code, body || undefined)
        }

        return await res.json() as AuthResponse
    }

    /** Unauthenticated JSON POST used by the passkey login ceremony. */
    private async postPublic<T>(path: string, body: unknown, label: string): Promise<T> {
        const requestOrigin = this.getActiveTransportOrigin()
        let res: Response
        try {
            res = await fetchThroughAuthProxy(this.buildUrl(path, requestOrigin), {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body)
            })
        } catch (error) {
            this.noteTransportError(requestOrigin, error)
            throw error
        }
        this.noteTransportResponse(requestOrigin, res.status)
        if (!res.ok) {
            const text = await res.text().catch(() => '')
            const code = parseErrorCode(text)
            const detail = text ? `: ${text}` : ''
            throw new ApiError(`${label}: HTTP ${res.status} ${res.statusText}${detail}`, res.status, code, text || undefined)
        }
        return await res.json() as T
    }

    async startPasskeyBrowser(operation: 'login' | 'register', body: PasskeyBrowserStartRequest): Promise<PasskeyBrowserStartResponse> {
        const path = `/api/passkey/browser/${operation}/start`
        return operation === 'register'
            ? await this.request(path, { method: 'POST', body: JSON.stringify(body) })
            : await this.postPublic(path, body, 'Passkey sign-in failed')
    }

    async exchangePasskeyCode(code: string, verifier: string): Promise<PasskeyBrowserExchangeResponse> {
        return await this.postPublic('/api/passkey/browser/exchange', { code, verifier }, 'Passkey sign-in failed')
    }

    async listPasskeys(options?: { signal?: AbortSignal }): Promise<PasskeyListResponse> {
        return await this.request<PasskeyListResponse>('/api/passkeys', options)
    }

    async deletePasskey(id: string): Promise<void> {
        await this.request(`/api/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' })
    }

    async bind(auth: { initData: string; accessToken: string }): Promise<AuthResponse> {
        const requestOrigin = this.getActiveTransportOrigin()
        let res: Response
        try {
            res = await fetchThroughAuthProxy(this.buildUrl('/api/bind', requestOrigin), {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(auth)
            })
        } catch (error) {
            this.noteTransportError(requestOrigin, error)
            throw error
        }
        this.noteTransportResponse(requestOrigin, res.status)

        if (!res.ok) {
            const body = await res.text().catch(() => '')
            const code = parseErrorCode(body)
            const detail = body ? `: ${body}` : ''
            throw new ApiError(`Bind failed: HTTP ${res.status} ${res.statusText}${detail}`, res.status, code, body || undefined)
        }

        return await res.json() as AuthResponse
    }

    /**
     * The identity this browser keeps session read state (and the session list's folded groups) under: one account on one
     * hub. A web JWT names its account in `ns`. **The hub's CLI token is no JWT** — 64 hex characters, no `ns` — and
     * reading `ns` off it threw, so every CLI-token browser got `null`: nothing was ever saved, and a refresh unfolded
     * every group (and the read watermark never left the page). Such a token names an account too, so the scope is its
     * fingerprint: stable for that account on that hub, and not the secret itself.
     */
    getReadStateScope(): string | null {
        const token = this.getToken?.() ?? this.token
        if (!token) return null
        const baseUrl = this.baseUrl ?? (typeof window === 'undefined' ? '' : window.location.origin)
        const parts = token.split('.')
        if (parts.length === 3) {
            try {
                const segment = parts[1]!.replace(/-/g, '+').replace(/_/g, '/')
                const payload = JSON.parse(atob(segment.padEnd(Math.ceil(segment.length / 4) * 4, '='))) as { ns?: unknown }
                if (typeof payload.ns === 'string' && payload.ns.trim()) return JSON.stringify([baseUrl, payload.ns.trim()])
                return JSON.stringify([baseUrl, 'default'])
            } catch { return JSON.stringify([baseUrl, 'default']) }
        }
        // 53-bit FNV-1a, hex: short, stable, and it does not put the token itself into a storage key.
        let hash = 0x811c9dc5
        for (let i = 0; i < token.length; i++) {
            hash ^= token.charCodeAt(i)
            hash = Math.imul(hash, 0x01000193) >>> 0
        }
        return JSON.stringify([baseUrl, `t:${hash.toString(16).padStart(8, '0')}:${token.length}`])
    }

    async updateSessionReadState(sessionId: string, state: SessionReadStateRequest): Promise<{ readState: SessionReadState }> {
        // `keepalive`: the last of what the page has read is told as the page goes away, and is to arrive.
        return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/read-state`, {
            method: 'PUT', body: JSON.stringify(state), keepalive: true
        })
    }

    /** `view: 'slim'` asks the hub for the compact list projection
     *  (SessionSummarySlim): detail-only fields (model/effort/hapiMcpUrl/
     *  model-error diagnostics) and empty-default fields are omitted from the
     *  wire. Rows are runtime-subsets of SessionSummary — every list consumer
     *  reads them through optional chaining / `?? default` (audited), so the
     *  response still satisfies SessionsResponse. Detail flows must NOT pass
     *  slim; they use getSession() for full metadata. */
    async getSessions(options?: {
        view?: 'slim'
        /** Ask the hub for its job verdict on each row (`attachedJobState` /
         *  `attachedJobLiveUntil`). Opt-in: a request without it gets exactly
         *  the JSON older hubs sent, which is what every other client reads. */
        jobStates?: true
        signal?: AbortSignal
        /** The rows the caller already holds, for a `304` — and, by being
         *  supplied, what makes this read conditional (`If-None-Match` with the
         *  validator of this identity's last answer on this exact path).
         *
         *  This is the one read the page polls every 5–15 s, so it is the one
         *  where a `304` pays: the hub answers "unchanged" with headers alone
         *  and skips serializing the whole list (`hub/src/web/routes/sessions.ts`,
         *  `sessionListEtagSource`). It must answer with the rows on screen
         *  *now* — SSE patches included — not with the projection that minted
         *  the validator (see `ApiRequestInit.onNotModified`). */
        onNotModified?: () => SessionsResponse | undefined
    }): Promise<SessionsResponse> {
        const params = new URLSearchParams()
        if (options?.view === 'slim') params.set('view', 'slim')
        if (options?.jobStates) params.set('jobStates', 'true')
        const search = params.toString()
        const query = search ? `?${search}` : ''
        // The clock comes with the answer, and `request` is where every answer is
        // read (`X-Hapi-Server-Time` first, so a `304` still refreshes it).
        return await this.request<SessionsResponse>(`/api/sessions${query}`, {
            signal: options?.signal,
            onNotModified: options?.onNotModified
        })
    }

    async getScratchlistSessionIds(options?: { signal?: AbortSignal }): Promise<string[]> {
        const response = await this.request<ScratchlistSessionIdsResponse>('/api/sessions/scratchlist-status', options)
        return response.sessionIds
    }

    async getHealth(options?: { signal?: AbortSignal }): Promise<HubHealthResponse> {
        return await this.request<HubHealthResponse>('/health', options)
    }

    async searchSessionContent(
        query: string,
        limit: number = 50,
        signal?: AbortSignal,
        sessionIds?: readonly string[]
    ): Promise<SessionContentSearchResponse> {
        const normalizedQuery = query.trim()
        if (sessionIds !== undefined) {
            const normalizedSessionIds = [...new Set(sessionIds.map((sessionId) => sessionId.trim()).filter(Boolean))]
            const chunks = chunkContentSearchSessionIds(normalizedSessionIds)
            if (chunks.length <= 1) {
                return await this.request<SessionContentSearchResponse>(
                    '/api/sessions/content-search',
                    {
                        method: 'POST',
                        signal,
                        body: JSON.stringify({
                            query: normalizedQuery,
                            limit,
                            sessionIds: normalizedSessionIds
                        })
                    }
                )
            }

            const responses = await Promise.all(chunks.map((chunk) => this.request<SessionContentSearchResponse>(
                '/api/sessions/content-search',
                {
                    method: 'POST',
                    signal,
                    body: JSON.stringify({
                        query: normalizedQuery,
                        limit,
                        sessionIds: chunk
                    })
                }
            )))
            return mergeContentSearchResponses(responses, limit)
        }
        const params = new URLSearchParams({ query: normalizedQuery, limit: String(limit) })
        return await this.request<SessionContentSearchResponse>(
            `/api/sessions/content-search?${params.toString()}`,
            { signal }
        )
    }

    async searchSessionContentMatches(
        sessionId: string,
        query: string,
        limit: number = 500,
        signal?: AbortSignal
    ): Promise<SessionContentMatchesResponse> {
        const params = new URLSearchParams({ query: query.trim(), limit: String(limit) })
        return await this.request<SessionContentMatchesResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/content-search?${params.toString()}`,
            { signal }
        )
    }

    async getPushVapidPublicKey(): Promise<PushVapidPublicKeyResponse> {
        return await this.request<PushVapidPublicKeyResponse>('/api/push/vapid-public-key')
    }

    async subscribePushNotifications(payload: PushSubscriptionPayload): Promise<void> {
        await this.request('/api/push/subscribe', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async syncCodexSession(payload?: CodexDesktopSyncRequest): Promise<CodexDesktopScriptResponse> {
        // 中文注释：当前按钮语义已改为“从 Codex 导入到 Hapi”；这里提交的是本地 transcript 对应的 Codex thread ID 列表。
        return await this.request<CodexDesktopScriptResponse>('/api/codex/sync-session', {
            method: 'POST',
            ...(payload ? { body: JSON.stringify(payload) } : {}),
            timeoutMs: null
        })
    }

    async getCodexSessions(cwd?: string | null, machineId?: string | null): Promise<CodexLocalSessionsResponse> {
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<CodexLocalSessionsResponse>(`/api/codex/sessions${query}`)
    }

    async getPiSessions(cwd?: string | null, machineId?: string | null): Promise<PiLocalSessionsResponse> {
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<PiLocalSessionsResponse>(`/api/pi/sessions${query}`)
    }

    async importPiSessions(payload: { sessionIds: string[]; cwd?: string | null; machineId?: string | null }): Promise<PiImportSessionsResponse> {
        return await this.request<PiImportSessionsResponse>('/api/pi/import-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async getOpencodeSessions(cwd?: string | null, machineId?: string | null): Promise<OpencodeLocalSessionsResponse> {
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<OpencodeLocalSessionsResponse>(`/api/opencode/sessions${query}`)
    }

    async importOpencodeSessions(payload: { sessionIds: string[]; cwd?: string | null; machineId?: string | null; model?: string | null; modelReasoningEffort?: string | null; permissionMode?: PermissionMode }): Promise<OpencodeImportSessionsResponse> {
        return await this.request<OpencodeImportSessionsResponse>('/api/opencode/import-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async getClaudeSessions(cwd?: string | null, machineId?: string | null): Promise<ClaudeLocalSessionsResponse> {
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<ClaudeLocalSessionsResponse>(`/api/claude/sessions${query}`)
    }

    async importClaudeSessions(payload: { sessionIds: string[]; cwd?: string | null; machineId?: string | null; model?: string | null; effort?: string | null; permissionMode?: PermissionMode }): Promise<ClaudeImportSessionsResponse> {
        return await this.request<ClaudeImportSessionsResponse>('/api/claude/import-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async getDshSessions(cwd?: string | null, machineId?: string | null): Promise<DshLocalSessionsResponse> {
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<DshLocalSessionsResponse>(`/api/dsh/sessions${query}`)
    }

    async importDshSessions(payload: { sessionIds: string[]; cwd?: string | null; machineId?: string | null; model?: string | null; modelReasoningEffort?: string | null; permissionMode?: PermissionMode }): Promise<DshImportSessionsResponse> {
        return await this.request<DshImportSessionsResponse>('/api/dsh/import-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async getCursorSessions(cwd?: string | null, machineId?: string | null): Promise<CursorLocalSessionsResponse> {
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<CursorLocalSessionsResponse>(`/api/cursor/sessions${query}`)
    }

    async importCursorSessions(payload: { sessionIds: string[]; cwd?: string | null; machineId?: string | null }): Promise<CursorImportSessionsResponse> {
        return await this.request<CursorImportSessionsResponse>('/api/cursor/import-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async archiveCodexSession(sessionId: string, machineId?: string | null): Promise<CodexArchiveSessionResponse> {
        // The hub gives the machine 120s to archive it.
        return await this.request<CodexArchiveSessionResponse>('/api/codex/archive-session', {
            method: 'POST',
            body: JSON.stringify({ sessionId, machineId: machineId ?? undefined }),
            timeoutMs: null
        })
    }

    async getCodexDesktopStatus(): Promise<CodexDesktopStatusResponse> {
        return await this.request<CodexDesktopStatusResponse>('/api/codex/status')
    }

    async getCodexDuplicateSessions(payload: CodexDesktopSyncRequest): Promise<CodexDuplicateSessionsResponse> {
        // 中文注释：重复会话检测只传本次用户勾选导入的 codexSessionId，避免把未选中的历史会话也纳入提示。
        return await this.request<CodexDuplicateSessionsResponse>('/api/codex/duplicate-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async mergeCodexDuplicateSessions(payload: CodexDesktopSyncRequest): Promise<CodexMergeDuplicateSessionsResponse> {
        // 中文注释：真正执行合并时沿用同一批选中 codexSessionId，保证检测范围与执行范围一致。
        return await this.request<CodexMergeDuplicateSessionsResponse>('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async restartCodexDesktop(): Promise<CodexDesktopScriptResponse> {
        // The hub gives the script on the machine 60s.
        return await this.request<CodexDesktopScriptResponse>('/api/codex/restart-desktop', {
            method: 'POST',
            timeoutMs: null
        })
    }

    async unsubscribePushNotifications(payload: PushUnsubscribePayload): Promise<void> {
        await this.request('/api/push/subscribe', {
            method: 'DELETE',
            body: JSON.stringify(payload)
        })
    }

    async setVisibility(payload: VisibilityPayload): Promise<void> {
        // `keepalive`: when the tab hides or the phone locks, the report must survive
        // page suspension so the hub knows to tear down the held SSE connection.
        await this.request('/api/visibility', {
            method: 'POST',
            body: JSON.stringify(payload),
            keepalive: true
        })
    }

    async getSession(sessionId: string, options?: { signal?: AbortSignal }): Promise<SessionResponse> {
        return await this.request<SessionResponse>(`/api/sessions/${encodeURIComponent(sessionId)}`, options)
    }

    async getSessionExport(
        sessionId: string,
        options?: { force?: boolean; signal?: AbortSignal; timeoutMs?: number | null }
    ): Promise<HapiSessionExportResponse> {
        const query = options?.force ? '?force=true' : ''
        return await this.request<HapiSessionExportResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/export${query}`,
            { signal: options?.signal, timeoutMs: options?.timeoutMs !== undefined ? options.timeoutMs : null }
        )
    }

    /** A messages query: the caller's options, plus what this client adds for its own needs. */
    private messagesQuery(options: MessagesPageOptions): { query: string; latestPage: boolean; catchUp: boolean } {
        const params = new URLSearchParams()
        if (options.beforeAt !== undefined && options.beforeAt !== null) {
            params.set('beforeAt', `${options.beforeAt}`)
        }
        if (options.beforeSeq !== undefined && options.beforeSeq !== null) {
            params.set('beforeSeq', `${options.beforeSeq}`)
        }
        if (options.afterAt !== undefined && options.afterAt !== null) {
            params.set('afterAt', `${options.afterAt}`)
        }
        if (options.afterSeq !== undefined && options.afterSeq !== null) {
            params.set('afterSeq', `${options.afterSeq}`)
        }
        if (options.untilAt !== undefined && options.untilAt !== null) {
            params.set('untilAt', `${options.untilAt}`)
        }
        if (options.untilSeq !== undefined && options.untilSeq !== null) {
            params.set('untilSeq', `${options.untilSeq}`)
        }
        if (options.epoch !== undefined && options.epoch !== null) {
            params.set('epoch', `${options.epoch}`)
        }
        if (options.limit !== undefined && options.limit !== null) {
            params.set('limit', `${options.limit}`)
        }
        if (options.previewMode === true) {
            params.set('previewMode', '1')
        }
        // A short latest page is a first paint. When its rows are all tool
        // activity — which the web folds into one collapsed card — the hub
        // answers with the full-size page instead, and the client need not make
        // a second, serial request for the context before anything can show.
        // Full pages and cursor pages are left alone; older hubs ignore the flag.
        const shortPage = options.limit !== undefined && options.limit !== null && options.limit < MESSAGES_PAGE_MAX
        const latestPage = !params.has('beforeAt') && !params.has('afterAt') && !params.has('untilAt')
        const minConversation = options.minConversation ?? (shortPage && latestPage ? FIRST_PAINT_MIN_CONVERSATION : undefined)
        if (minConversation !== undefined) {
            params.set('minConversation', `${minConversation}`)
        }
        return {
            query: params.toString(),
            latestPage,
            catchUp: params.has('afterAt')
        }
    }

    private messagesUrl(sessionId: string, query: string): string {
        return `/api/sessions/${encodeURIComponent(sessionId)}/messages${query ? `?${query}` : ''}`
    }

    private async fetchMessagesPage(
        sessionId: string,
        query: string,
        fingerprinted: boolean,
        signal?: AbortSignal
    ): Promise<MessagesResponse> {
        // Tail rows carry the fingerprint of what was served, so that a later
        // reconcile can tell the rows that changed from the ones the window
        // already holds. Older hubs ignore the flag.
        const full = fingerprinted ? `${query}${query ? '&' : ''}withRowHashes=1` : query
        const prefetched = this.takePrefetchedPage(sessionId, full)
        if (prefetched) {
            this.cutPrefetchedWith(prefetched, signal)
            // A low-priority GET stuck before headers must not hold a tap for
            // the full transport deadline. Stop it before the one foreground
            // retry below. Never discard a downloading body or time out a tap
            // that started on the foreground in the first place.
            let handoff: ReturnType<typeof setTimeout> | undefined
            if (prefetched.headersArrived && !prefetched.headersArrived()) {
                const rtt = typeof navigator === 'undefined' ? 0
                    : (navigator as Navigator & { connection?: { rtt?: number } }).connection?.rtt ?? 0
                const budget = Math.min(4000, Math.max(350, 3 * rtt, 2 * (this.pageTimeEwma ?? 0)))
                handoff = setTimeout(() => {
                    if (!prefetched.headersArrived?.()) {
                        prefetched.abort(new SupersededRequestError('Slow background page ceded to foreground'))
                    }
                }, budget)
            }
            try {
                const result = await prefetched.response
                if (signal?.aborted) throw signal.reason
                if (!prefetched.isCurrent()) throw new SupersededRequestError('Prefetch identity changed')
                if (prefetched.stillRelevant?.() !== false) return result
            } catch (error) {
                // Speculative work must not turn an open into a failed load.
                if (prefetched.warmExpiresAt === undefined || signal?.aborted || !prefetched.isCurrent()) throw error
            } finally {
                clearTimeout(handoff)
            }
        }
        return await this.timedPage(() => this.request<MessagesResponse>(this.messagesUrl(sessionId, full), { signal }))
    }

    /**
     * Notes how long a page of messages took to come. Only pages that landed are noted: a page
     * that failed, was cut or timed out says nothing about how long the next one waits.
     */
    private notePageTime(startedAt: number): void {
        // A single sample is bounded by the ceiling: a tab that was suspended, or a clock that
        // jumped, must not keep the wait long for page after page once the line is itself again.
        const took = Math.min(PREFETCHED_PAGE_TTL_MAX_MS, Math.max(0, Date.now() - startedAt))
        this.pageTimeEwma = this.pageTimeEwma === null ? took : this.pageTimeEwma + PAGE_TIME_EWMA_ALPHA * (took - this.pageTimeEwma)
    }

    /**
     * How long a page started on the tap waits for the session to ask for it: the line's
     * recent page time, times `PREFETCHED_PAGE_TTL_PAGE_TIMES`, between `PREFETCHED_PAGE_TTL_MS`
     * and `PREFETCHED_PAGE_TTL_MAX_MS`. Until a page has landed it is the least, as it always was.
     */
    getPrefetchedPageTtlMs(): number {
        if (this.pageTimeEwma === null) return PREFETCHED_PAGE_TTL_MS
        return Math.min(PREFETCHED_PAGE_TTL_MAX_MS, Math.max(PREFETCHED_PAGE_TTL_MS, this.pageTimeEwma * PREFETCHED_PAGE_TTL_PAGE_TIMES))
    }

    /** A page request of this client, timed for `getPrefetchedPageTtlMs` once it lands. */
    private async timedPage<T>(start: () => Promise<T>): Promise<T> {
        const startedAt = Date.now()
        const response = await start()
        this.notePageTime(startedAt)
        return response
    }

    private forgetPrefetchedPage(key: string, entry: PrefetchedPage): void {
        if (this.prefetchedPages.get(key) !== entry) return
        this.prefetchedPages.delete(key)
        entry.warm?.detach()
        entry.abort(new SupersededRequestError('The prefetched page is no longer current'))
    }

    private dropExpiredPrefetchedPages(now: number = Date.now()): void {
        for (const [key, entry] of this.prefetchedPages) {
            const ttl = entry.warm ? WARM_PAGE_TTL_MS : this.getPrefetchedPageTtlMs()
            if (!entry.isCurrent() || now < entry.at || now - entry.at >= ttl
                || (entry.warmExpiresAt !== undefined && now >= entry.warmExpiresAt)) {
                this.forgetPrefetchedPage(key, entry)
            }
        }
    }

    /** Invalidate speculative bytes immediately, even if new work is paused. */
    reconcileWarmMessages(versions: ReadonlyMap<string, string>): void {
        this.dropExpiredPrefetchedPages()
        for (const [key, entry] of this.prefetchedPages) {
            if (entry.warm && versions.get(entry.sessionId) !== entry.warm.version) {
                this.forgetPrefetchedPage(key, entry)
            }
        }
    }

    /** The page prefetched for `sessionId` when it is exactly the one now asked for. */
    private takePrefetchedPage(sessionId: string, query: string): PrefetchedPage | null {
        this.dropExpiredPrefetchedPages()
        const key = ApiClient.prefetchedKey(sessionId, query)
        const entry = this.prefetchedPages.get(key)
        if (!entry) return null
        if (entry.warm) {
            // No tap promoted it. A foreground validation must hit the Hub.
            this.forgetPrefetchedPage(key, entry)
            return null
        }
        // Taken once: the next request of this shape is a new request.
        this.prefetchedPages.delete(key)
        return entry
    }

    /**
     * The page's query is `options`, and is what the pagination fixtures record
     * (three platforms replay them); `signal` is the transport's own, and cuts
     * the request when it aborts.
     */
    async getMessages(sessionId: string, options: MessagesPageOptions, signal?: AbortSignal): Promise<MessagesResponse> {
        const { query, latestPage, catchUp } = this.messagesQuery(options)
        if (isFullLatestPage(options.limit ?? null, latestPage)) {
            const mark = takeReconcilePageMark(sessionId)
            if (mark) {
                return await this.getReconcilePage(sessionId, mark, signal)
            }
        }
        return await this.fetchMessagesPage(sessionId, query, (latestPage && options.limit != null) || catchUp, signal)
    }

    /**
     * Start a session's first page before anything asks for it. The session
     * page only asks once it has rendered the rows it already holds — 150 ms
     * and more on a slow phone — and the request then has to wait for the
     * network on top of that. The router calls this on the tap.
     *
     * The next `getMessages` for the session that asks for exactly this page
     * gets this response, in flight or not. A request of another shape leaves
     * it where it is: a session opened right after another one is asked for a
     * catch-up page first, and its first page must still be there when it
     * asks. An unconsumed page is dropped after `PREFETCHED_PAGE_TTL_MS`. A
     * failure of an unconsumed page is swallowed; a consumed one surfaces to
     * the caller like any failed request.
     */
    prefetchMessages(sessionId: string, options: MessagesPageOptions): void {
        const { query, latestPage } = this.messagesQuery(options)
        if (!latestPage) return
        const full = `${query}${query ? '&' : ''}withRowHashes=1`
        this.stashPrefetchedPage(sessionId, full)
    }

    /**
     * Start the reconcile's fingerprint list on the tap too, next to the first
     * page. The reconcile that follows an open's first page compares that list
     * with the rows the persisted window holds; it only needs the window's
     * epoch, which the tap already knows. By the time the first page has
     * landed the list has too, and the reconcile is a row request instead of
     * a list request and then a row request.
     *
     * The list is asked for under any epoch (see ./reconcilePage). A hub that
     * has moved the session's epoch on since the window read its rows — what
     * every settled streamed block does — answers it with the list as the
     * page is now, and the store checks the window against that list by id
     * and drops what it no longer holds. A hub that does not know the
     * parameter answers with the page itself, which the store checks by id
     * as before.
     */
    prefetchReconcileManifest(sessionId: string, epoch: number): void {
        this.stashPrefetchedPage(sessionId, reconcileManifestQuery(epoch))
    }

    /** Start only the same first page the click path can take. No manifest,
     *  no window activation and no publication to any frontend store. */
    async warmMessages(
        sessionId: string,
        options: MessagesPageOptions,
        version: string,
        signal: AbortSignal,
        stillRelevant?: () => boolean
    ): Promise<MessagesResponse | undefined> {
        const { query, latestPage } = this.messagesQuery(options)
        if (!latestPage || !options.limit || signal.aborted || !this.getAuthToken()) return
        const full = `${query}&withRowHashes=1`
        this.dropExpiredPrefetchedPages()
        const key = ApiClient.prefetchedKey(sessionId, full)
        const existing = this.prefetchedPages.get(key)
        if (existing && !existing.warm) return // foreground owns it
        if (existing?.warm?.version === version) {
            await existing.response
            return
        }
        if (existing) this.forgetPrefetchedPage(key, existing)
        const entry = this.stashPrefetchedPage(sessionId, full, true)
        const cancel = () => this.forgetPrefetchedPage(key, entry)
        const detach = () => signal.removeEventListener('abort', cancel)
        entry.stillRelevant = stillRelevant
        entry.warm = { version, bytes: 0, detach }
        signal.addEventListener('abort', cancel, { once: true })
        try {
            const result = await entry.response
            this.dropExpiredPrefetchedPages()
            if (!entry.warm || this.prefetchedPages.get(key) !== entry) return
            if (result.page.direction !== 'latest' || result.page.reset) {
                cancel()
                return
            }
            entry.warm.bytes = estimateStructuredBytes(result, MAX_WARM_PAGE_BYTES + 1)
            if (entry.warm.bytes > MAX_WARM_PAGE_BYTES) {
                cancel()
                return
            }
            let count = 0
            let bytes = 0
            for (const [otherKey, other] of [...this.prefetchedPages].reverse()) {
                if (!other.warm) continue
                bytes += other.warm.bytes
                if (++count > MAX_WARM_PAGES || bytes > WARM_PAGE_BUDGET) this.forgetPrefetchedPage(otherKey, other)
            }
            return this.prefetchedPages.get(key) === entry ? result : undefined
        } catch (error) {
            if (entry.warm && this.prefetchedPages.get(key) === entry) {
                cancel()
                throw error
            }
            return undefined
        } finally {
            detach()
        }
    }

    private stashPrefetchedPage(sessionId: string, query: string, background = false): PrefetchedPage {
        this.dropExpiredPrefetchedPages()
        const key = ApiClient.prefetchedKey(sessionId, query)
        const existing = this.prefetchedPages.get(key)
        if (existing?.warmExpiresAt !== undefined && existing.stillRelevant?.() !== false) {
            existing.warm?.detach()
            existing.warm = undefined
            existing.at = Date.now()
            return existing
        }
        if (existing) this.forgetPrefetchedPage(key, existing)
        const controller = new AbortController()
        const startedAt = Date.now()
        // Each ApiClient has an immutable logical Hub. Bind even a completed
        // handoff to the credentials that fetched it, not just the session id.
        const token = this.getAuthToken()
        const isCurrent = () => token === this.getAuthToken()
        let received = false
        const response = this.request<MessagesResponse>(this.messagesUrl(sessionId, query), {
            signal: controller.signal,
            ...(background ? { priority: 'low' as const, onHeaders: () => { received = true } } : {})
        }).then(result => {
            if (!isCurrent()) throw new SupersededRequestError('Prefetch identity changed')
            return result
        })
        const entry: PrefetchedPage = {
            sessionId, query, at: startedAt, response, isCurrent,
            warmExpiresAt: background ? startedAt + WARM_PAGE_TTL_MS : undefined,
            headersArrived: background ? () => received : undefined,
            abort: (reason: unknown) => controller.abort(reason)
        }
        this.prefetchedPages.set(key, entry)
        void response.then(() => {
            if (!background) this.notePageTime(startedAt)
        }, () => {
            // A speculative failure after a tap but before getMessages is not reusable.
            if (background && !entry.warm) this.forgetPrefetchedPage(key, entry)
        })
        return entry
    }

    /**
     * A prefetched page was started on the tap, before anything could hand it
     * a signal. While it is out the browser holds the page's address: Chrome
     * lets one request for an address through at a time and keeps the next one
     * waiting behind it (measured: with the first page held on the wire, every
     * later ask for it waited too, 20 s each, and none reached the hub). So
     * the consumer that gives up waiting cuts the request itself.
     */
    private cutPrefetchedWith(page: PrefetchedPage, signal: AbortSignal | undefined): void {
        if (!signal) return
        if (signal.aborted) {
            page.abort(signal.reason)
            return
        }
        signal.addEventListener('abort', () => page.abort(signal.reason), { once: true })
    }

    /**
     * The fingerprint list prefetched for `sessionId`'s open, whatever the hub
     * answered with, if nobody took it yet: the latest one when the session
     * was tapped twice.
     */
    private takePrefetchedManifest(sessionId: string): PrefetchedPage | null {
        this.dropExpiredPrefetchedPages()
        let newestKey: string | null = null
        let newest: PrefetchedPage | null = null
        for (const [key, entry] of this.prefetchedPages) {
            if (entry.sessionId !== sessionId || !isReconcileManifestQuery(entry.query)) continue
            if (!newest || entry.at > newest.at) {
                newestKey = key
                newest = entry
            }
        }
        if (newestKey === null || !newest) return null
        this.prefetchedPages.delete(newestKey)
        return newest
    }

    /**
     * The gap-recovery reconcile (see ./reconcilePage). The page metadata —
     * cursors, hasMore, snapshot head, epoch — is always the whole page's;
     * only `messages` narrows to what the window is missing or holds stale.
     * The list rides along on the page (`page.rowHashes`): read under another
     * epoch than the window's rows were, it is the page's range as the hub
     * holds it now, and the window store checks its rows against it.
     */
    private async getReconcilePage(sessionId: string, mark: ReconcileMark, signal?: AbortSignal): Promise<MessagesResponse> {
        const wholePage = `limit=${MESSAGES_PAGE_MAX}`
        const fetchWholePage = () => this.fetchMessagesPage(sessionId, wholePage, true, signal)
        // A cold open, or a window saved before the hub labelled pages, differs
        // in most of the page: the page itself is the cheaper request.
        if (labelledRowCount(mark) < RECONCILE_MIN_LABELLED_ROWS) {
            return await fetchWholePage()
        }
        const fetchList = () => this.timedPage(() => this.request<MessagesResponse>(this.messagesUrl(sessionId, reconcileManifestQuery(mark.epoch)), { signal }))
        const isList = (response: MessagesResponse): response is ListResponse => response.page.rowHashes !== undefined
        let list: MessagesResponse
        const prefetched = this.takePrefetchedManifest(sessionId)
        if (!prefetched) {
            list = await fetchList()
        } else {
            this.cutPrefetchedWith(prefetched, signal)
            let taken: MessagesResponse | null = null
            try {
                taken = await prefetched.response
            } catch {
                // A prefetch nobody owed anything to: ask again.
            }
            if (taken && !isList(taken)) {
                // The hub answered with the page itself: an older hub, which
                // does not know the list is wanted under any epoch, once the
                // session's epoch has moved on — or a reset verdict. That page
                // is the answer, as it always was.
                return taken
            }
            // The list was asked for on the tap, next to the first page. One
            // read under an earlier epoch than the window has read a page
            // under (the first page found the epoch moved on after the list
            // was read) predates a removal that page already lacks: it is not
            // this window's to be checked against, so the list is asked for
            // again — and is answered by the page itself unless the hub knows
            // the parameter.
            list = taken && isReconcileList(taken, mark) ? taken : await fetchList()
        }
        // An older hub answers the plain page. So does the hub for a list it
        // will not serve (a reset verdict): the page is the answer then.
        if (!isList(list)) {
            return list
        }
        if (!isReconcileList(list, mark)) {
            // Read under an epoch the window has already read a page under:
            // it may still list rows that page lacked. The page is the answer.
            return await fetchWholePage()
        }
        const changed = rowsToFetch(mark, list.page.rowHashes)
        if (changed.length > RECONCILE_MAX_IDS) {
            return await fetchWholePage()
        }
        let messages: MessagesResponse['messages'] = []
        if (changed.length > 0) {
            // Asked for under the epoch the list named. The hub answers an id
            // list it has since left with the page itself: the page then.
            const rows = await this.timedPage(() => this.request<MessagesResponse>(
                this.messagesUrl(
                    sessionId,
                    `limit=${MESSAGES_PAGE_MAX}&knownEpoch=${list.page.epoch}&withRowHashes=1&ids=${changed.map(encodeURIComponent).join(',')}`
                ),
                { signal }
            ))
            if (rows.page.epoch !== list.page.epoch) {
                return rows
            }
            messages = rows.messages
        }
        return { messages, page: list.page }
    }

    async getMessageContext(
        sessionId: string,
        messageId: string,
        options: { signal?: AbortSignal } = {}
    ): Promise<MessageContextResponse | null> {
        return await this.request<MessageContextResponse | null>(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/context`,
            { signal: options.signal }
        )
    }

    async getMessage(
        sessionId: string,
        messageId: string,
        options: { signal?: AbortSignal } = {}
    ): Promise<{ message: DecryptedMessage }> {
        return await this.request<{ message: DecryptedMessage }>(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}`,
            { signal: options.signal }
        )
    }

    async getGitStatus(sessionId: string, options?: { signal?: AbortSignal }): Promise<GitCommandResponse> {
        return await this.request<GitCommandResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/git-status`, options)
    }

    async getGitDiffNumstat(sessionId: string, staged: boolean, options?: { signal?: AbortSignal }): Promise<GitCommandResponse> {
        const params = new URLSearchParams()
        params.set('staged', staged ? 'true' : 'false')
        return await this.request<GitCommandResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/git-diff-numstat?${params.toString()}`, options)
    }

    async getGitDiffFile(sessionId: string, path: string, staged?: boolean, options?: { signal?: AbortSignal }): Promise<GitCommandResponse> {
        const params = new URLSearchParams()
        params.set('path', path)
        if (staged !== undefined) {
            params.set('staged', staged ? 'true' : 'false')
        }
        return await this.request<GitCommandResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/git-diff-file?${params.toString()}`, options)
    }

    async searchSessionFiles(sessionId: string, query: string, limit?: number, signal?: AbortSignal): Promise<FileSearchResponse> {
        const params = new URLSearchParams()
        if (query) {
            params.set('query', query)
        }
        if (limit !== undefined) {
            params.set('limit', `${limit}`)
        }
        const qs = params.toString()
        return await this.request<FileSearchResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/files${qs ? `?${qs}` : ''}`, { signal })
    }

    async getGeneratedImageBlob(
        sessionId: string,
        imageId: string,
        options?: GeneratedImageRequestOptions
    ): Promise<Blob> {
        return await this.fetchGeneratedImageBlob(sessionId, imageId, options, 0)
    }

    private async fetchGeneratedImageBlob(
        sessionId: string,
        imageId: string,
        options?: GeneratedImageRequestOptions,
        attempt: number = 0,
        overrideToken?: string | null
    ): Promise<Blob> {
        const { signal, timeoutMs } = options ?? {}
        const waitMs = timeoutMs !== undefined ? timeoutMs : GENERATED_IMAGE_TIMEOUT_MS
        const headers = new Headers()
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = overrideToken !== undefined
            ? (overrideToken ?? (liveToken ?? this.token))
            : (liveToken ?? this.token)
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        const requestOrigin = this.getActiveTransportOrigin()
        const url = this.buildUrl(`/api/sessions/${encodeURIComponent(sessionId)}/generated-images/${encodeURIComponent(imageId)}`, requestOrigin)
        const wait = beginWait(signal, waitMs, true)
        // Set once the answer was noted with its status: the pool hears of a failed request once, not again as the error thrown for it.
        let failureNoted = false
        try {
            const fetchInit: RequestInit = {
                headers,
                ...(wait.signal ? { signal: wait.signal } : {})
            }
            let res = await fetchThroughAuthProxy(url, fetchInit)
            // A 5xx is told to the pool once its body is read (below): whether it is the hub's own answer is in the body.
            if (!isTransportFailureStatus(res.status)) this.noteTransportResponse(requestOrigin, res.status)
            // Hub returns ETag + immutable Cache-Control (#927). Default fetch cache stores 200
            // responses so remounts avoid RPC; on 304 the body is empty — read from cache.
            if (res.status === 304) {
                res = await fetchThroughAuthProxy(url, { ...fetchInit, cache: 'force-cache' })
            }
            if (res.status === 401 && attempt === 0 && this.onUnauthorized) {
                wait.stopWaiting()
                const refreshed = await this.onUnauthorized()
                if (refreshed) {
                    this.token = refreshed
                    return await this.fetchGeneratedImageBlob(sessionId, imageId, options, attempt + 1, refreshed)
                }
            }
            if (!res.ok) {
                const body = await res.text().catch(() => undefined)
                // A 5xx with the hub's own error body (a session whose machine is offline: 503 `rpc_target_missing`) is the hub
                // answering, and the entry carried it — told as `request` tells it, from the body.
                if (isTransportFailureStatus(res.status)) this.noteFailedAnswer(requestOrigin, res.status, body ?? '')
                failureNoted = true
                const code = body ? parseErrorCode(body) : undefined
                throw new ApiError(`HTTP ${res.status}`, res.status, code, body)
            }
            return await res.blob()
        } catch (error) {
            const thrown = wait.gaveUp() ? new ApiTimeoutError('GET', waitMs as number) : error
            if (!failureNoted) this.noteTransportError(requestOrigin, thrown)
            throw thrown
        } finally {
            wait.stopWaiting()
        }
    }

    async readSessionFile(sessionId: string, path: string, maxBytes?: number, options?: { signal?: AbortSignal }): Promise<FileReadResponse> {
        const params = new URLSearchParams()
        params.set('path', path)
        if (maxBytes !== undefined) params.set('maxBytes', String(maxBytes))
        return await this.request<FileReadResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/file?${params.toString()}`, options)
    }

    async listSessionDirectory(sessionId: string, path?: string, options?: { signal?: AbortSignal }): Promise<ListDirectoryResponse> {
        const params = new URLSearchParams()
        if (path) {
            params.set('path', path)
        }

        const qs = params.toString()
        return await this.request<ListDirectoryResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/directory${qs ? `?${qs}` : ''}`,
            options
        )
    }

    async uploadFile(
        sessionId: string,
        filename: string,
        content: string,
        mimeType: string,
        options?: { signal?: AbortSignal; timeoutMs?: number | null }
    ): Promise<UploadFileResponse> {
        // No wait of the page's by default: the file is as long on its way up as the line takes to carry it.
        return await this.request<UploadFileResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/upload`, {
            method: 'POST',
            body: JSON.stringify({ filename, content, mimeType }),
            signal: options?.signal,
            timeoutMs: options?.timeoutMs !== undefined ? options.timeoutMs : null
        })
    }

    async initChunkedUpload(
        sessionId: string,
        payload: InitChunkedUploadRequest,
        options?: { signal?: AbortSignal; timeoutMs?: number | null }
    ): Promise<InitChunkedUploadResponse> {
        return await this.request<InitChunkedUploadResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/uploads`, {
            method: 'POST',
            body: JSON.stringify(payload),
            signal: options?.signal,
            ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {})
        })
    }

    async uploadFileChunk(
        sessionId: string,
        uploadId: string,
        index: number,
        chunk: Blob | ArrayBuffer | Uint8Array,
        options?: { signal?: AbortSignal; timeoutMs?: number | null }
    ): Promise<UploadChunkResponse> {
        return await this.request<UploadChunkResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/uploads/${encodeURIComponent(uploadId)}/chunk?index=${index}`,
            {
                method: 'POST',
                headers: { 'content-type': 'application/octet-stream' },
                body: chunk as BodyInit,
                signal: options?.signal,
                // Callers (e.g. chunked attachment upload) can supply a per-chunk timeout.
                timeoutMs: options?.timeoutMs !== undefined ? options.timeoutMs : null
            }
        )
    }

    async finalizeChunkedUpload(
        sessionId: string,
        uploadId: string,
        options?: { signal?: AbortSignal; timeoutMs?: number | null }
    ): Promise<UploadFileResponse> {
        return await this.request<UploadFileResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/uploads/${encodeURIComponent(uploadId)}/finalize`,
            {
                method: 'POST',
                signal: options?.signal,
                // The hub gives the CLI 60s to write the file out.
                timeoutMs: options?.timeoutMs !== undefined ? options.timeoutMs : null
            }
        )
    }

    async abortChunkedUpload(sessionId: string, uploadId: string): Promise<AbortChunkedUploadResponse> {
        return await this.request<AbortChunkedUploadResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/uploads/${encodeURIComponent(uploadId)}/abort`,
            {
                method: 'POST'
            }
        )
    }

    async deleteUploadFile(sessionId: string, path: string): Promise<DeleteUploadResponse> {
        return await this.request<DeleteUploadResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/upload/delete`, {
            method: 'POST',
            body: JSON.stringify({ path })
        })
    }

    async resumeSession(sessionId: string, opts?: { permissionMode?: string }): Promise<string> {
        const response = await this.request<{ sessionId: string }>(
            `/api/sessions/${encodeURIComponent(sessionId)}/resume`,
            {
                method: 'POST',
                // A process has to start: the hub gives the spawn 30s (60s for Codex) and then up to 60s more for it to be ready.
                timeoutMs: null,
                ...(opts?.permissionMode !== undefined && {
                    body: JSON.stringify({ permissionMode: opts.permissionMode })
                })
            }
        )
        return response.sessionId
    }

    async getCursorChatStoreStatus(sessionId: string, options?: { signal?: AbortSignal }): Promise<CursorChatStoreStatus> {
        return await this.request<CursorChatStoreStatus>(
            `/api/sessions/${encodeURIComponent(sessionId)}/cursor-chat-store`,
            options
        )
    }

    async sendMessage(
        sessionId: string,
        text: string,
        localId?: string | null,
        attachments?: AttachmentMetadata[],
        scheduledAt?: number | null,
        deliveryMode?: MessageDeliveryMode,
        options?: { signal?: AbortSignal },
    ): Promise<SendMessageResponse | void> {
        const answer = await this.request<SendMessageResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
            method: 'POST',
            // Aborting the fetch stops the wait on this device only: the hub may still be
            // holding the request. What happens next is useSendMessage's to settle.
            signal: options?.signal,
            body: JSON.stringify({
                text,
                localId: localId ?? undefined,
                attachments: attachments ?? undefined,
                scheduledAt: scheduledAt ?? undefined,
                deliveryMode: deliveryMode ?? undefined,
            })
        })
        // What says whether the message was taken in. A hub that says it in another way took it in.
        return answer && typeof answer === 'object' ? answer : undefined
    }

    async getQueuedState(sessionId: string, localIds: string[]): Promise<QueuedStateResponse> {
        return await this.request<QueuedStateResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/queued-state`,
            {
                method: 'POST',
                body: JSON.stringify({ localIds })
            }
        )
    }

    async listSessionTasks(sessionId: string, options?: { signal?: AbortSignal }): Promise<SessionTaskListResponse> {
        return await this.request<SessionTaskListResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/tasks`,
            options
        )
    }

    async createSessionTask(sessionId: string, request: CreateSessionTaskRequest): Promise<SessionTaskResponse> {
        return await this.request<SessionTaskResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/tasks`,
            {
                method: 'POST',
                body: JSON.stringify(request)
            }
        )
    }

    async updateSessionTask(
        sessionId: string,
        taskId: string,
        request: UpdateSessionTaskRequest
    ): Promise<SessionTaskResponse> {
        return await this.request<SessionTaskResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}`,
            {
                method: 'PATCH',
                body: JSON.stringify(request)
            }
        )
    }

    async deleteSessionTask(sessionId: string, taskId: string): Promise<SessionTaskDeleteResponse> {
        return await this.request<SessionTaskDeleteResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}`,
            { method: 'DELETE' }
        )
    }

    /** Sends the task's next prompt now. The hub answers 409 `prompt_pending` while one of its prompts waits. */
    async runSessionTask(sessionId: string, taskId: string): Promise<SessionTaskResponse> {
        return await this.request<SessionTaskResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}/run`,
            { method: 'POST' }
        )
    }

    /** The newest runs of a session's tasks first; at most `limit` (200 at most, 50 by the hub's default). */
    async listSessionTaskRuns(sessionId: string, limit?: number, options?: { signal?: AbortSignal }): Promise<SessionTaskRunListResponse> {
        const query = limit !== undefined ? `?limit=${limit}` : ''
        return await this.request<SessionTaskRunListResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/tasks/history${query}`,
            options
        )
    }

    // ── Bots ────────────────────────────────────────────────────────
    // The contract lives in shared/src/bots.ts. The item write routes
    // return bodies the contract does not name yet, so those are not read:
    // callers refetch the item list and the needs-you feed after a write.

    async listBots(options?: { signal?: AbortSignal }): Promise<BotListResponse> {
        return await this.request<BotListResponse>('/api/bots', options)
    }

    async createBot(request: CreateBotRequest): Promise<BotResponse> {
        return await this.request<BotResponse>('/api/bots', {
            method: 'POST',
            body: JSON.stringify(request)
        })
    }

    async getBot(botId: string, options?: { signal?: AbortSignal }): Promise<BotResponse> {
        return await this.request<BotResponse>(`/api/bots/${encodeURIComponent(botId)}`, options)
    }

    async updateBot(botId: string, request: UpdateBotRequest): Promise<BotResponse> {
        return await this.request<BotResponse>(`/api/bots/${encodeURIComponent(botId)}`, {
            method: 'PATCH',
            body: JSON.stringify(request)
        })
    }

    /** Archives the bot; its home chat and worker sessions are kept. */
    async deleteBot(botId: string): Promise<BotDeletedResponse> {
        return await this.request<BotDeletedResponse>(`/api/bots/${encodeURIComponent(botId)}`, { method: 'DELETE' })
    }

    async listBotItems(botId: string, options?: { signal?: AbortSignal }): Promise<BotItemListResponse> {
        return await this.request<BotItemListResponse>(`/api/bots/${encodeURIComponent(botId)}/items`, options)
    }

    async createBotItem(botId: string, request: CreateBotItemRequest): Promise<void> {
        await this.request(`/api/bots/${encodeURIComponent(botId)}/items`, {
            method: 'POST',
            body: JSON.stringify(request)
        })
    }

    async updateBotItem(botId: string, itemId: string, request: UpdateBotItemRequest): Promise<void> {
        await this.request(`/api/bots/${encodeURIComponent(botId)}/items/${encodeURIComponent(itemId)}`, {
            method: 'PATCH',
            body: JSON.stringify(request)
        })
    }

    /** Puts the item to the owner; only the bot's home chat may call it. */
    async askBotItem(botId: string, itemId: string, request: BotItemAskRequest): Promise<void> {
        await this.request(`/api/bots/${encodeURIComponent(botId)}/items/${encodeURIComponent(itemId)}/ask`, {
            method: 'POST',
            body: JSON.stringify(request)
        })
    }

    /** An owner's comment; the hub relays it into the home chat as a new message. */
    async commentBotItem(botId: string, itemId: string, text: string): Promise<void> {
        await this.request(`/api/bots/${encodeURIComponent(botId)}/items/${encodeURIComponent(itemId)}/comments`, {
            method: 'POST',
            body: JSON.stringify({ text } satisfies BotItemCommentRequest)
        })
    }

    async listBotItemEvents(botId: string, itemId: string, options?: { signal?: AbortSignal }): Promise<BotItemEventsResponse> {
        return await this.request<BotItemEventsResponse>(
            `/api/bots/${encodeURIComponent(botId)}/items/${encodeURIComponent(itemId)}/events`,
            options
        )
    }

    async listBotNeedsYou(botId: string, options?: { signal?: AbortSignal }): Promise<NeedsYouResponse> {
        return await this.request<NeedsYouResponse>(`/api/bots/${encodeURIComponent(botId)}/needs-you`, options)
    }

    async listBotWorkers(botId: string, options?: { signal?: AbortSignal }): Promise<BotWorkersResponse> {
        return await this.request<BotWorkersResponse>(`/api/bots/${encodeURIComponent(botId)}/workers`, options)
    }

    /**
     * Cancels a queued message. `automatic`: the request is the page's own and not the user's hand —
     * made by the reconciler, or as the page leaves — and the hub does not resolve by it a row whose
     * delivery it cannot make out; that row is left for the user to decide on.
     */
    async cancelMessage(sessionId: string, messageId: string, options: { automatic?: true } = {}): Promise<CancelMessageResponse> {
        // `keepalive`: a cancel tapped just before the page is closed must still reach the hub,
        // or a message the user watched disappear goes out after all.
        const response = await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}${options.automatic === true ? '?automatic=1' : ''}`,
            { method: 'DELETE', keepalive: true }
        )
        return response as CancelMessageResponse
    }

    async steerMessage(sessionId: string, messageId: string): Promise<SteerQueuedMessageResponse> {
        const response = await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/steer`,
            { method: 'POST' }
        )
        return response as SteerQueuedMessageResponse
    }

    async retryIndeterminateMessage(sessionId: string, messageId: string): Promise<RetryIndeterminateMessageResponse> {
        return await this.request<RetryIndeterminateMessageResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/retry`,
            { method: 'POST' }
        )
    }

    /** Force re-deliver one queued row to the CLI ("send now" / ↑ affordance). */
    async deliverQueuedMessageNow(sessionId: string, messageId: string): Promise<DeliverQueuedMessageNowResponse> {
        return await this.request<DeliverQueuedMessageNowResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/deliver-now`,
            { method: 'POST' }
        )
    }

    async abortSession(sessionId: string): Promise<void> {
        // The stop keeps its own time (useStopSession): five seconds to the force, thirty-five to its failure.
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/abort`, {
            method: 'POST',
            body: JSON.stringify({}),
            timeoutMs: null
        })
    }

    /**
     * Stop a session that an abort did not stop or cannot reach. Takes an
     * offline session. `kill` is the caller's word that the session can be
     * resumed once its process is gone, so the Runner may end it.
     */
    async forceStopSession(sessionId: string, options: { kill: boolean }): Promise<ForceStopResponse> {
        return await this.request<ForceStopResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/force-stop`,
            { method: 'POST', body: JSON.stringify(options), timeoutMs: null }
        )
    }

    /**
     * Open one session again in place: the hub ends its process and starts
     * another, which is the hub's own 90s budget per session and more than an
     * ordinary write waits. Bounded all the same (see
     * `SESSION_RESTART_REQUEST_TIMEOUT_MS`): a hub that never answers is an
     * error the dialog says, not a button that stays disabled for ever.
     */
    async restartSession(
        sessionId: string,
        body: SessionRestartRequest = {},
        options?: { signal?: AbortSignal }
    ): Promise<SessionRestartResponse> {
        return await this.request<SessionRestartResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/restart`,
            { method: 'POST', body: JSON.stringify(body), timeoutMs: SESSION_RESTART_REQUEST_TIMEOUT_MS, signal: options?.signal }
        )
    }

    /**
     * Restart many sessions in one run the hub carries out itself. The answer
     * says the run was started, not that it is done: it is watched through
     * `getSessionRestartRun`, which is the only way to see how it goes.
     *
     * The hub plans the run before it answers (`maintenance.ts`: the plan is
     * built, then the 202) and does the restarts behind the answer, so the
     * ordinary write timeout is the whole of the wait. A hub that never answers
     * is then an error the page can show, not a confirm dialog stuck on
     * "Starting…" with both of its buttons disabled (2026-12-11 audit).
     */
    async runSessionRestartAll(body: SessionRestartAllRequest = {}): Promise<SessionRestartRunStarted> {
        return await this.request<SessionRestartRunStarted>(
            '/api/maintenance/sessions/restart-all',
            { method: 'POST', body: JSON.stringify(body) }
        )
    }

    /**
     * What a restart-all would do, and nothing else: the hub plans and answers
     * `{plan, counts}` without starting a run. This is what the confirm says,
     * so the count a reader is promised is the count the run acts on.
     *
     * Read on the hub's one thread, but bounded: the body carries no
     * `sessionIds` beyond the scope of the ask, and the hub answers a request
     * past 64 KiB with 413.
     */
    async previewSessionRestartAll(
        body: SessionRestartAllRequest = {},
        options?: { signal?: AbortSignal }
    ): Promise<SessionRestartPlanCounts> {
        const answer = await this.request<{ plan?: unknown; counts: SessionRestartPlanCounts }>(
            '/api/maintenance/sessions/restart-all',
            { method: 'POST', body: JSON.stringify({ ...body, dryRun: true }), signal: options?.signal }
        )
        // The one plan, with its stale meters: the confirm's numbers and the records it can clear both come from the
        // same dry run, so a page cannot offer to clear a meter the plan would not list (2026-12-11 audit, I-4).
        const staleMeters = staleJobMetersOf(answer.plan)
        return staleMeters.length > 0 ? { ...answer.counts, staleMeters } : answer.counts
    }

    /**
     * The run of the moment in the caller's namespace: the one being watched, or
     * null. The hub answers `no-store` — a run's progress is not a page to come
     * back to — and the request asks for no copy of its own either.
     */
    async getCurrentSessionRestartRun(options?: { signal?: AbortSignal }): Promise<SessionRestartRun | null> {
        const answer = await this.request<{ current: SessionRestartRun | null }>(
            '/api/maintenance/sessions/restart-all',
            { signal: options?.signal, cache: 'no-store' }
        )
        return answer.current ?? null
    }

    /**
     * One run by id. Two answers mean the run is not here any more, and they say
     * different things: `410 Gone` with the run it remembers the end of
     * (`expiredSessionRestartRun`), and `404 run_not_found` for an id it has never
     * heard of.
     */
    async getSessionRestartRun(runId: string, options?: { signal?: AbortSignal }): Promise<SessionRestartRun> {
        return await this.request<SessionRestartRun>(
            `/api/maintenance/sessions/restart-all/${encodeURIComponent(runId)}`,
            { signal: options?.signal, cache: 'no-store' }
        )
    }

    /**
     * Stops a run: what is in flight finishes, nothing further is started. The
     * hub answers as soon as it has marked the run, so an ordinary write wait is
     * enough — and a cancel that never lands is an answer the page has to show
     * (the run is still going), not a request left hanging (2026-12-11 audit).
     */
    async cancelSessionRestartRun(runId: string): Promise<{ cancelling: true }> {
        return await this.request<{ cancelling: true }>(
            `/api/maintenance/sessions/restart-all/${encodeURIComponent(runId)}/cancel`,
            { method: 'POST', body: '{}' }
        )
    }

    async clearConversation(sessionId: string): Promise<{ sessionId: string }> {
        // The hub gives the agent 120s.
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/clear`, { method: 'POST', timeoutMs: null })
    }

    async implementCodexPlan(sessionId: string, planId: string): Promise<void> {
        // The hub gives the agent 60s.
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/codex/plan/implement`, {
            method: 'POST', body: JSON.stringify({ planId }), timeoutMs: null
        })
    }

    async branchConversation(sessionId: string, options: BranchConversationRequest): Promise<BranchConversationResponse> {
        // A new session comes out of it: the hub waits up to 90s for the agent's own session to be bound to it.
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/branch`, {
            method: 'POST', body: JSON.stringify(options), timeoutMs: null
        })
    }

    async forkConversation(sessionId: string, messageLocalId?: string, latestCompleted = false, boundary?: ForkBoundary): Promise<{ sessionId: string }> {
        return await this.request<{ sessionId: string }>(
            `/api/sessions/${encodeURIComponent(sessionId)}/fork`,
            {
                method: 'POST',
                body: JSON.stringify({
                    ...(latestCompleted ? { latestCompleted: true } : {}),
                    ...(messageLocalId ? { messageLocalId } : {}),
                    ...(boundary ? { boundary } : {})
                }),
                // The hub gives the agent 120s and then up to 90s for the fork's session to be bound.
                timeoutMs: null
            }
        )
    }

    async forkPreview(sessionId: string, intent: 'current' | 'message' | 'rewind', messageLocalId?: string): Promise<ForkPreviewResponse> {
        return await this.request<ForkPreviewResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/fork-preview`,
            {
                method: 'POST',
                body: JSON.stringify({ intent, ...(messageLocalId ? { messageLocalId } : {}) }),
                // Of an archived fork the machine verifies the store first, which the hub gives 120s.
                timeoutMs: null
            }
        )
    }

    async rewindConversation(sessionId: string, messageLocalId: string, boundary?: ForkBoundary): Promise<{ success: true }> {
        return await this.request<{ success: true }>(
            `/api/sessions/${encodeURIComponent(sessionId)}/rewind`,
            {
                method: 'POST',
                body: JSON.stringify({ messageLocalId, ...(boundary ? { boundary } : {}) }),
                // The hub gives the agent 120s.
                timeoutMs: null
            }
        )
    }

    async archiveSession(sessionId: string): Promise<void> {
        // Longer than most: before it says a session is archived the hub asks its agent to end (30s to
        // acknowledge) and its runner to prove the process is gone (a 90s budget, for a slow tree on Windows).
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/archive`, {
            method: 'POST',
            body: JSON.stringify({}),
            timeoutMs: 120_000
        })
    }

    async acknowledgeModelError(sessionId: string, eventId: string): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/model-error/acknowledge`, {
            method: 'POST',
            body: JSON.stringify({ eventId })
        })
    }

    async bridgeModelError(
        sessionId: string,
        eventId: string,
        options?: RequestSignalOptions
    ): Promise<{ ok: boolean; reason?: string }> {
        const path = `/api/sessions/${encodeURIComponent(sessionId)}/model-error/bridge`
        const waitMs = options?.timeoutMs !== undefined ? options.timeoutMs : WRITE_REQUEST_TIMEOUT_MS
        const tryOnce = async (overrideToken: string | null, waitSignal?: AbortSignal): Promise<Response> => {
            const headers = new Headers({ 'content-type': 'application/json' })
            const liveToken = this.getToken ? this.getToken() : null
            const authToken = overrideToken ?? liveToken ?? this.token
            if (authToken) {
                headers.set('authorization', `Bearer ${authToken}`)
            }
            return fetchThroughAuthProxy(this.buildUrl(path), {
                method: 'POST',
                headers,
                body: JSON.stringify({ eventId }),
                ...(waitSignal ? { signal: waitSignal } : {})
            })
        }

        const runAttempt = async (overrideToken: string | null): Promise<Response> => {
            const wait = beginWait(options?.signal, waitMs)
            try {
                const res = await tryOnce(overrideToken, wait.signal)
                if (res.status === 401 && overrideToken === null && this.onUnauthorized) {
                    wait.stopWaiting()
                    const refreshed = await this.onUnauthorized()
                    if (refreshed) {
                        this.token = refreshed
                        return await runAttempt(refreshed)
                    }
                }
                return res
            } catch (error) {
                if (wait.gaveUp()) throw new ApiTimeoutError('POST', waitMs as number)
                throw error
            } finally {
                wait.stopWaiting()
            }
        }

        const res = await runAttempt(null)
        if (res.status === 401) {
            throw new Error(SESSION_EXPIRED_MESSAGE)
        }

        const text = await res.text()
        let body: { ok?: boolean; reason?: string; error?: string } | null = null
        try {
            body = text ? JSON.parse(text) as { ok?: boolean; reason?: string; error?: string } : null
        } catch {
            body = null
        }

        if (res.status === 409 && body && typeof body.ok === 'boolean') {
            return { ok: body.ok, reason: body.reason }
        }

        if (!res.ok) {
            const detail = body?.error ?? text
            throw new ApiError(
                `HTTP ${res.status} ${res.statusText}: ${detail}`,
                res.status,
                undefined,
                detail || undefined
            )
        }

        // A 2xx that is not the hub's `{ ok }` envelope never reached the hub:
        // an auth gateway can answer with an HTML sign-in page at status 200.
        // Reporting ok:true there makes SessionChat latch the event as pending,
        // leaving "Bridging…" disabled forever while no CLI request was made.
        if (!body || typeof body.ok !== 'boolean') {
            throw new ApiError(
                `HTTP ${res.status} ${res.statusText}: unexpected bridge response`,
                res.status,
                undefined,
                text || undefined
            )
        }

        return { ok: body.ok, reason: body.reason }
    }

    async setModelErrorAutoBridge(sessionId: string, enabled: boolean): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/model-error/auto-bridge-setting`, {
            method: 'POST',
            body: JSON.stringify({ enabled })
        })
    }

    async reopenSession(sessionId: string): Promise<ReopenSessionResponse> {
        // A process has to start: the hub gives the spawn 30s (60s for Codex) and then up to 60s more for it to be ready.
        return await this.request<ReopenSessionResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/reopen`,
            { method: 'POST', body: JSON.stringify({}), timeoutMs: null }
        )
    }

    /**
     * Migrate a legacy stream-json Cursor session to ACP. See tiann/hapi#824.
     *
     * Refusals (e.g. running session, missing on-disk store, target collision)
     * are returned as structured `{ok: false, reason, message}` outcomes
     * rather than thrown - the UI surfaces the reason to the operator and the
     * underlying state on disk is unchanged.
     *
     * 401s trigger the same onUnauthorized refresh path as the shared
     * `request()` helper so an expired JWT silently re-auths instead of
     * hard-failing the migration dialog (Codex review #34 P2).
     */
    async migrateCursorSessionToAcp(
        sessionId: string,
        body: CursorMigrateToAcpRequest = {},
        options?: RequestSignalOptions
    ): Promise<CursorMigrateOutcome> {
        const path = `/api/sessions/${encodeURIComponent(sessionId)}/migrate-to-acp`
        const waitMs = options?.timeoutMs !== undefined ? options.timeoutMs : WRITE_REQUEST_TIMEOUT_MS
        const tryOnce = async (overrideToken: string | null, waitSignal?: AbortSignal): Promise<Response> => {
            const headers = new Headers({ 'content-type': 'application/json' })
            const liveToken = this.getToken ? this.getToken() : null
            const authToken = overrideToken ?? liveToken ?? this.token
            if (authToken) {
                headers.set('authorization', `Bearer ${authToken}`)
            }
            return fetchThroughAuthProxy(this.buildUrl(path), {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                ...(waitSignal ? { signal: waitSignal } : {})
            })
        }

        const runAttempt = async (overrideToken: string | null): Promise<Response> => {
            const wait = beginWait(options?.signal, waitMs)
            try {
                const res = await tryOnce(overrideToken, wait.signal)
                if (res.status === 401 && overrideToken === null && this.onUnauthorized) {
                    wait.stopWaiting()
                    const refreshed = await this.onUnauthorized()
                    if (refreshed) {
                        this.token = refreshed
                        return await runAttempt(refreshed)
                    }
                }
                return res
            } catch (error) {
                if (wait.gaveUp()) throw new ApiTimeoutError('POST', waitMs as number)
                throw error
            } finally {
                wait.stopWaiting()
            }
        }

        const res = await runAttempt(null)
        if (res.status === 401) {
            throw new Error(SESSION_EXPIRED_MESSAGE)
        }
        const text = await res.text()
        let parsed: CursorMigrateOutcome | null = null
        try {
            parsed = text ? JSON.parse(text) as CursorMigrateOutcome : null
        } catch {
            parsed = null
        }
        if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
            return parsed
        }
        throw new Error(`HTTP ${res.status} ${res.statusText}: ${text}`)
    }

    async switchSession(sessionId: string): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/switch`, {
            method: 'POST',
            body: JSON.stringify({})
        })
    }

    async setPermissionMode(sessionId: string, mode: PermissionMode): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/permission-mode`, {
            method: 'POST',
            body: JSON.stringify({ mode })
        })
    }

    async setCollaborationMode(sessionId: string, mode: CodexCollaborationMode): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/collaboration-mode`, {
            method: 'POST',
            body: JSON.stringify({ mode })
        })
    }

    async setModel(
        sessionId: string,
        model: { provider: string; modelId: string } | string | null,
        options?: { effort: string | null }
    ): Promise<void> {
        // Past the hub's longest ordinary path for a pick, which is past the ordinary write timeout (`MODEL_SWITCH_TIMEOUT_MS`).
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/model`, {
            method: 'POST',
            body: JSON.stringify(options ? { model, effort: options.effort } : { model }),
            timeoutMs: MODEL_SWITCH_TIMEOUT_MS
        })
    }

    // Not a model pick: the hub sends this config to the session's process at once, waits for it as long as the page does
    // (`DEFAULT_RPC_TIMEOUT_MS` = `WRITE_REQUEST_TIMEOUT_MS`), and nothing is restarted for it.
    async setModelReasoningEffort(sessionId: string, modelReasoningEffort: string | null): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/model-reasoning-effort`, {
            method: 'POST',
            body: JSON.stringify({ modelReasoningEffort })
        })
    }

    // Not a model pick either; see `setModelReasoningEffort`.
    async setEffort(sessionId: string, effort: string | null): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/effort`, {
            method: 'POST',
            body: JSON.stringify({ effort })
        })
    }

    async setServiceTier(sessionId: string, serviceTier: string | null): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/service-tier`, {
            method: 'POST',
            body: JSON.stringify({ serviceTier })
        })
    }

    async approvePermission(
        sessionId: string,
        requestId: string,
        modeOrOptions?: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan' | {
            mode?: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan'
            allowTools?: string[]
            decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
            answers?: Record<string, string[]> | Record<string, { answers: string[] }>
        }
    ): Promise<void> {
        const body = typeof modeOrOptions === 'string' || modeOrOptions === undefined
            ? { mode: modeOrOptions }
            : modeOrOptions
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}/approve`, {
            method: 'POST',
            body: JSON.stringify(body)
        })
    }

    async denyPermission(
        sessionId: string,
        requestId: string,
        options?: {
            decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
        }
    ): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}/deny`, {
            method: 'POST',
            body: JSON.stringify(options ?? {})
        })
    }

    async getMachines(options?: { signal?: AbortSignal }): Promise<MachinesResponse> {
        return await this.request<MachinesResponse>('/api/machines', options)
    }

    /** Pass an empty string to clear the custom name and fall back to the hostname. */
    async renameMachine(machineId: string, displayName: string): Promise<void> {
        await this.request(`/api/machines/${encodeURIComponent(machineId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ displayName })
        })
    }

    async getSqliteStorageUsage(options?: { signal?: AbortSignal }): Promise<SqliteStorageUsageResponse> {
        return await this.request<SqliteStorageUsageResponse>('/api/storage/sqlite', options)
    }

    async getHubSettings(options?: { signal?: AbortSignal }): Promise<HubSettingsResponse> {
        return await this.request<HubSettingsResponse>('/api/hub-settings', options)
    }

    async updateHubSettings(settings: UpdateHubSettingsRequest): Promise<HubSettingsResponse> {
        return await this.request<HubSettingsResponse>('/api/hub-settings', {
            method: 'PUT',
            body: JSON.stringify(settings)
        })
    }

    async getAgentModelConfig(options?: { signal?: AbortSignal }): Promise<AgentModelConfigStatusResponse> {
        return await this.request<AgentModelConfigStatusResponse>('/api/agent-model-config', options)
    }

    async updateAgentModelConfig(
        payload: UpdateAgentModelConfigRequest
    ): Promise<AgentModelConfigStatusResponse> {
        return await this.request<AgentModelConfigStatusResponse>('/api/agent-model-config', {
            method: 'PUT',
            body: JSON.stringify(payload)
        })
    }

    /** Asks every online runner what saving `payload` would change there. Nothing is saved. */
    async previewAgentModelConfig(payload: UpdateAgentModelConfigRequest): Promise<PreviewAgentModelConfigResponse> {
        return await this.request<PreviewAgentModelConfigResponse>('/api/agent-model-config/preview', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async inspectAgentModelConfig(machineId: string): Promise<InspectAgentModelConfigResponse> {
        return await this.request<InspectAgentModelConfigResponse>(
            `/api/agent-model-config/machines/${encodeURIComponent(machineId)}/inspect`
        )
    }

    async reapplyAgentModelConfig(machineId: string): Promise<ReapplyAgentModelConfigResponse> {
        return await this.request<ReapplyAgentModelConfigResponse>(
            `/api/agent-model-config/machines/${encodeURIComponent(machineId)}/reapply`,
            { method: 'POST' }
        )
    }

    async getModelCatalog(options?: { signal?: AbortSignal }): Promise<ModelCatalogStatusResponse> {
        return await this.request<ModelCatalogStatusResponse>('/api/model-catalog', options)
    }

    /**
     * The hub's record of the calls that went through its entry for one machine, newest first: the
     * calls its sessions asked for and the ones it made for other machines. Never a key, a token,
     * or anything that was said.
     */
    async getModelCatalogCalls(machineId: string, options?: { signal?: AbortSignal }): Promise<ModelCallAuditResponse> {
        return await this.request<ModelCallAuditResponse>(
            `/api/model-catalog/calls?machineId=${encodeURIComponent(machineId)}`,
            options
        )
    }

    async updateModelCatalogSource(
        sourceId: string,
        payload: UpdateModelCatalogSourceRequest
    ): Promise<ModelCatalogStatusResponse> {
        return await this.request<ModelCatalogStatusResponse>(
            `/api/model-catalog/sources/${encodeURIComponent(sourceId)}`,
            {
                method: 'PATCH',
                body: JSON.stringify(payload),
            }
        )
    }

    async addModelCatalogModel(payload: AddModelCatalogModelRequest): Promise<ModelCatalogStatusResponse> {
        return await this.request<ModelCatalogStatusResponse>('/api/model-catalog/models', {
            method: 'POST',
            body: JSON.stringify(payload),
        })
    }

    async updateModelCatalogModel(
        modelId: string,
        payload: UpdateModelCatalogModelRequest
    ): Promise<ModelCatalogStatusResponse> {
        return await this.request<ModelCatalogStatusResponse>(
            `/api/model-catalog/models/${encodeURIComponent(modelId)}`,
            {
                method: 'PATCH',
                body: JSON.stringify(payload),
            }
        )
    }

    async setModelCatalogModelsShown(payload: SetModelCatalogModelsShownRequest): Promise<ModelCatalogStatusResponse> {
        return await this.request<ModelCatalogStatusResponse>('/api/model-catalog/models/shown', {
            method: 'POST',
            body: JSON.stringify(payload),
        })
    }

    /** Reads a gateway's model list again; without `machineId` the hub picks a machine that can reach it. */
    async discoverModelCatalogSource(
        sourceId: string,
        options?: { machineId?: string }
    ): Promise<ModelCatalogStatusResponse> {
        return await this.request<ModelCatalogStatusResponse>(
            `/api/model-catalog/sources/${encodeURIComponent(sourceId)}/discover`,
            {
                method: 'POST',
                body: JSON.stringify(options ?? {}),
                timeoutMs: 60_000,
            }
        )
    }

    /** Reads every machine that is online again, from the page: the list is what they have now. */
    async recollectModelCatalog(): Promise<ModelCatalogStatusResponse> {
        return await this.request<ModelCatalogStatusResponse>('/api/model-catalog/collect', {
            method: 'POST',
            body: '{}',
            timeoutMs: 180_000,
        })
    }

    async recollectModelCatalogMachine(machineId: string): Promise<ModelCatalogStatusResponse> {
        return await this.request<ModelCatalogStatusResponse>(
            `/api/model-catalog/machines/${encodeURIComponent(machineId)}/collect`,
            {
                method: 'POST',
                body: '{}',
                timeoutMs: 65_000,
            }
        )
    }

    async probeModelCatalogMachine(machineId: string): Promise<ModelCatalogStatusResponse> {
        return await this.request<ModelCatalogStatusResponse>(
            `/api/model-catalog/machines/${encodeURIComponent(machineId)}/probe`,
            {
                method: 'POST',
                body: '{}',
                timeoutMs: 60_000,
            }
        )
    }

    /**
     * Changes a gateway's address. The hub refuses (409, `gateway-exists`) while another gateway
     * already has that address.
     */
    async setModelCatalogSourceAddress(sourceId: string, baseUrl: string): Promise<ModelCatalogStatusResponse> {
        return await this.request<ModelCatalogStatusResponse>(
            `/api/model-catalog/sources/${encodeURIComponent(sourceId)}`,
            {
                method: 'PATCH',
                body: JSON.stringify({ baseUrl }),
            }
        )
    }

    /** Deletes a gateway and its models; the hub refuses (409, `gateway-in-use`) while a machine holds its key. */
    async deleteModelCatalogSource(sourceId: string): Promise<ModelCatalogStatusResponse> {
        return await this.request<ModelCatalogStatusResponse>(
            `/api/model-catalog/sources/${encodeURIComponent(sourceId)}`,
            { method: 'DELETE' }
        )
    }

    /** Forgets a machine's record in the list (one the hub no longer knows). */
    async deleteModelCatalogMachine(machineId: string): Promise<ModelCatalogStatusResponse> {
        return await this.request<ModelCatalogStatusResponse>(
            `/api/model-catalog/machines/${encodeURIComponent(machineId)}`,
            { method: 'DELETE' }
        )
    }

    /** The owner confirmed that the list could not be read; only then does the hub write into a new list. */
    async acknowledgeModelCatalogUnreadable(): Promise<ModelCatalogStatusResponse> {
        return await this.request<ModelCatalogStatusResponse>('/api/model-catalog/unreadable/acknowledge', {
            method: 'POST',
            body: '{}',
        })
    }

    /** Deletes a model of the list. */
    async deleteModelCatalogModel(modelId: string): Promise<ModelCatalogStatusResponse> {
        return await this.request<ModelCatalogStatusResponse>(
            `/api/model-catalog/models/${encodeURIComponent(modelId)}`,
            { method: 'DELETE' }
        )
    }

    async deleteModelCatalog(): Promise<ModelCatalogStatusResponse> {
        return await this.request<ModelCatalogStatusResponse>('/api/model-catalog', {
            method: 'DELETE',
        })
    }

    async getUsageSummary(
        range: '7d' | '30d' | 'all' = '7d',
        timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        options?: { signal?: AbortSignal }
    ): Promise<UsageSummaryResponse> {
        const params = new URLSearchParams({
            range,
            timeZone
        })
        return await this.request<UsageSummaryResponse>(`/api/usage/summary?${params.toString()}`, options)
    }

    async getUsageQuotas(refresh?: boolean, options?: { signal?: AbortSignal }): Promise<UsageQuotasResponse> {
        return await this.request<UsageQuotasResponse>(`/api/usage/quotas${refresh ? '?refresh=1' : ''}`, options)
    }

    async getMachineAgentQuotas(machineId: string, refresh?: boolean, options?: { signal?: AbortSignal }): Promise<AgentQuotasResponse> {
        return await this.request<AgentQuotasResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/agent-quotas${refresh ? '?refresh=1' : ''}`,
            options
        )
    }

    async restartMachineRunner(machineId: string): Promise<{ message: string }> {
        return await this.request<{ message: string }>(
            `/api/machines/${encodeURIComponent(machineId)}/restart-runner`,
            { method: 'POST', body: '{}' }
        )
    }

    async listMachineDirectory(
        machineId: string,
        path: string,
        options?: { includeHidden?: boolean }
    ): Promise<MachineListDirectoryResponse> {
        return await this.request<MachineListDirectoryResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/list-directory`,
            {
                method: 'POST',
                body: JSON.stringify({ path, includeHidden: options?.includeHidden === true })
            }
        )
    }

    async getMachineAgentAvailability(machineId: string, options?: { signal?: AbortSignal }): Promise<AgentAvailabilityResponse> {
        return await this.request<AgentAvailabilityResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/agent-availability`,
            options
        )
    }

    async checkMachinePathsExists(
        machineId: string,
        paths: string[]
    ): Promise<MachinePathsExistsResponse> {
        return await this.request<MachinePathsExistsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/paths/exists`,
            {
                method: 'POST',
                body: JSON.stringify({ paths })
            }
        )
    }

    async spawnSession(
        machineId: string,
        directory: string,
        agent?: AgentFlavor,
        model?: string,
        modelReasoningEffort?: string,
        yolo?: boolean,
        sessionType?: 'simple' | 'worktree',
        worktreeName?: string,
        effort?: string,
        permissionMode?: PermissionMode,
        serviceTier?: 'fast' | 'standard',
        collaborationMode?: CodexCollaborationMode,
        copilotAgentMode?: CopilotAgentMode,
        startingMode?: 'remote' | 'pty'
    ): Promise<SpawnResponse> {
        // A process has to start: the hub gives the spawn 30s (60s for Codex) and then up to 15s for the session to come up.
        return await this.request<SpawnResponse>(`/api/machines/${encodeURIComponent(machineId)}/spawn`, {
            method: 'POST',
            timeoutMs: null,
            body: JSON.stringify({
                directory,
                agent,
                model,
                modelReasoningEffort,
                yolo,
                sessionType,
                worktreeName,
                effort,
                permissionMode,
                serviceTier,
                collaborationMode,
                copilotAgentMode,
                startingMode
            })
        })
    }

    async getMachineAgyModels(
        machineId: string,
        options?: { refresh?: boolean; signal?: AbortSignal }
    ): Promise<AgyModelsResponse> {
        // Without `refresh` the machine may answer from its cached catalog.
        const query = options?.refresh ? '?refresh=true' : ''
        return await this.request<AgyModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/agy-models${query}`,
            { signal: options?.signal }
        )
    }

    async getMachineClaudeModels(machineId: string, options?: { signal?: AbortSignal }): Promise<ClaudeModelsResponse> {
        return await this.request<ClaudeModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/claude-models`,
            options
        )
    }

    async getMachineDshModels(machineId: string, options?: { signal?: AbortSignal }): Promise<DshModelsResponse> {
        return await this.request<DshModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/dsh-models`,
            options
        )
    }

    async getMachinePiModels(machineId: string, options?: { signal?: AbortSignal }): Promise<PiModelsResponse> {
        return await this.request<PiModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/pi-models`,
            options
        )
    }

    async getMachineCodexModels(machineId: string, options?: { signal?: AbortSignal }): Promise<CodexModelsResponse> {
        return await this.request<CodexModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/codex-models`,
            options
        )
    }

    async getSessionCodexModels(sessionId: string, options?: { signal?: AbortSignal }): Promise<CodexModelsResponse> {
        return await this.request<CodexModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/codex-models`,
            options
        )
    }

    async getSessionOpencodeModels(sessionId: string, options?: { signal?: AbortSignal }): Promise<OpencodeModelsResponse> {
        return await this.request<OpencodeModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/opencode-models`,
            options
        )
    }

    async getSessionOpencodeReasoningEffortOptions(sessionId: string, options?: { signal?: AbortSignal }): Promise<OpencodeReasoningEffortResponse> {
        return await this.request<OpencodeReasoningEffortResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/opencode-reasoning-effort-options`,
            options
        )
    }

    async getSessionCursorModels(sessionId: string, options?: { signal?: AbortSignal }): Promise<CursorModelsResponse> {
        return await this.request<CursorModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/cursor-models`,
            options
        )
    }

    /** Generic Pi session endpoint — replaces per-method wrappers. */
    async callPiEndpoint<T = unknown>(sessionId: string, path: string, init?: RequestInit): Promise<T> {
        return await this.request<T>(
            `/api/sessions/${encodeURIComponent(sessionId)}/pi-${path}`,
            init
        )
    }

    async getMachineCursorModels(machineId: string, options?: { signal?: AbortSignal }): Promise<CursorModelsResponse> {
        return await this.request<CursorModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/cursor-models`,
            options
        )
    }

    async getMachineOpencodeModelsForCwd(machineId: string, cwd: string, options?: { signal?: AbortSignal }): Promise<OpencodeModelsResponse> {
        return await this.request<OpencodeModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/opencode-models?cwd=${encodeURIComponent(cwd)}`,
            options
        )
    }

    async getMachineOpencodeModelVariants(machineId: string, cwd?: string | null, options?: { signal?: AbortSignal }): Promise<OpencodeModelVariantsResponse> {
        return await this.request<OpencodeModelVariantsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/opencode-model-variants${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''}`,
            options
        )
    }

    async getMachineGrokModelsForCwd(machineId: string, cwd: string, options?: { signal?: AbortSignal }): Promise<GrokModelsResponse> {
        return await this.request<GrokModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/grok-models?cwd=${encodeURIComponent(cwd)}`,
            options
        )
    }

    async getMachineCopilotModelsForCwd(machineId: string, cwd: string, options?: { signal?: AbortSignal }): Promise<CopilotModelsResponse> {
        return await this.request<CopilotModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/copilot-models?cwd=${encodeURIComponent(cwd)}`,
            options
        )
    }

    async getMachineKimiModelsForCwd(machineId: string, cwd: string, options?: { signal?: AbortSignal }): Promise<KimiModelsResponse> {
        return await this.request<KimiModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/kimi-models?cwd=${encodeURIComponent(cwd)}`,
            options
        )
    }

    async getSessionKimiModels(sessionId: string, options?: { signal?: AbortSignal }): Promise<KimiModelsResponse> {
        return await this.request<KimiModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/kimi-models`,
            options
        )
    }

    async getSessionDshModels(sessionId: string, options?: { signal?: AbortSignal }): Promise<DshModelsResponse> {
        return await this.request<DshModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/dsh-models`,
            options
        )
    }

    async getSessionHermesModels(sessionId: string, options?: { signal?: AbortSignal }): Promise<HermesModelsResponse> {
        return await this.request<HermesModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/hermes-models`,
            options
        )
    }

    // ZCode rides the same opaque ACP config-option catalog shape as hermes
    // (`providerId\modelId` values); the hub route mirrors hermes-models.
    async getSessionZcodeModels(sessionId: string, options?: { signal?: AbortSignal }): Promise<HermesModelsResponse> {
        return await this.request<HermesModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/zcode-models`,
            options
        )
    }

    async getSessionGrokModels(sessionId: string, options?: { signal?: AbortSignal }): Promise<GrokModelsResponse> {
        return await this.request<GrokModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/grok-models`,
            options
        )
    }

    async getSessionCopilotModels(sessionId: string, options?: { signal?: AbortSignal }): Promise<CopilotModelsResponse> {
        return await this.request<CopilotModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/copilot-models`,
            options
        )
    }

    async setCopilotAgentMode(sessionId: string, mode: CopilotAgentMode): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/copilot-agent-mode`, {
            method: 'POST',
            body: JSON.stringify({ mode })
        })
    }

    async getSessionCopilotReasoningEffortOptions(sessionId: string, options?: { signal?: AbortSignal }): Promise<CopilotReasoningEffortResponse> {
        return await this.request<CopilotReasoningEffortResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/copilot-reasoning-effort-options`,
            options
        )
    }

    async getSessionKimiReasoningEffortOptions(sessionId: string, options?: { signal?: AbortSignal }): Promise<KimiReasoningEffortResponse> {
        return await this.request<KimiReasoningEffortResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/kimi-reasoning-effort-options`,
            options
        )
    }

    async getSessionGrokReasoningEffortOptions(sessionId: string, options?: { signal?: AbortSignal }): Promise<GrokReasoningEffortResponse> {
        return await this.request<GrokReasoningEffortResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/grok-reasoning-effort-options`,
            options
        )
    }

    async getSlashCommands(sessionId: string, options?: { signal?: AbortSignal }): Promise<SlashCommandsResponse> {
        return await this.request<SlashCommandsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/slash-commands`,
            options
        )
    }

    async getSkills(sessionId: string, options?: { signal?: AbortSignal }): Promise<SkillsResponse> {
        return await this.request<SkillsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/skills`,
            options
        )
    }

    async renameSession(sessionId: string, name: string | null | undefined, titleLocked?: boolean): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ name, titleLocked })
        })
    }

    async setSessionTranslateInput(sessionId: string, enabled: boolean): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ translateInput: enabled })
        })
    }

    async getFeatures(options?: { signal?: AbortSignal }): Promise<{
        githubPrAwareness: { enabled: boolean; source: 'env' | 'file' | 'default' }
        prChipDisplay: import('@hapi/protocol').PrChipDisplayProfile
        inputTranslation?: { available: boolean }
    }> {
        return await this.request('/api/features', options)
    }

    /**
     * Cold-start consolidator: sessions (slim) + machines + features in one
     * round trip. Payloads are byte-compatible with their standalone
     * endpoints so the caller can seed the per-key query caches directly.
     */
    async getBootstrap(options?: { signal?: AbortSignal }): Promise<{
        sessions: unknown[]
        machines: MachinesResponse['machines']
        features: {
            githubPrAwareness: { enabled: boolean; source: 'env' | 'file' | 'default' }
            prChipDisplay: import('@hapi/protocol').PrChipDisplayProfile
        }
        voiceBackend: { backend: string | null; backends: string[] }
        /** Hub clock, present when the seed asked for job verdicts. */
        serverTime?: number
    }> {
        // `jobStates`: seed the first paint with the hub's own busy/clearable
        // answer (same opt-in as GET /sessions) instead of leaving the list to
        // derive it until the standalone GET lands.
        //
        // The clock of this answer is sampled in `request` like every other one
        // (`X-Hapi-Server-Time`, so a `304` still refreshes it); the body's
        // `serverTime` is still on the answer for callers that read it.
        //
        // Deliberately *not* conditional, unlike the list it seeds: this is the
        // first read of a fresh client (`App.tsx` runs it once per connection and
        // refuses to re-seed), so there is never a validator to present — a
        // conditional request here could only ever come back `200`. The route
        // does carry one (`/api/bootstrap`), for a client that one day re-seeds
        // the same connection and can say what a `304` means.
        return await this.request<{
            sessions: unknown[]
            machines: MachinesResponse['machines']
            features: {
                githubPrAwareness: { enabled: boolean; source: 'env' | 'file' | 'default' }
                prChipDisplay: import('@hapi/protocol').PrChipDisplayProfile
            }
            voiceBackend: { backend: string | null; backends: string[] }
            serverTime?: number
        }>('/api/bootstrap?jobStates=true', options)
    }

    async patchFeatures(patch: { githubPrAwareness?: boolean }): Promise<{
        githubPrAwareness: { enabled: boolean; source: 'env' | 'file' | 'default' }
        prChipDisplay: import('@hapi/protocol').PrChipDisplayProfile
        inputTranslation?: { available: boolean }
    }> {
        return await this.request('/api/features', {
            method: 'PATCH',
            body: JSON.stringify(patch)
        })
    }

    async setSessionExternalRefs(
        sessionId: string,
        externalRefs: import('@/types/api').ExternalRef[]
    ): Promise<{ ok: true; externalRefs: import('@/types/api').ExternalRef[] }> {
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/external-refs`, {
            method: 'PUT',
            body: JSON.stringify({ externalRefs })
        })
    }

    async upsertSessionExternalRef(
        sessionId: string,
        ref: import('@/types/api').ExternalRef
    ): Promise<{ ok: true; externalRefs: import('@/types/api').ExternalRef[] }> {
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/external-refs/upsert`, {
            method: 'POST',
            body: JSON.stringify({ ref })
        })
    }

    async removePrimarySessionExternalRef(
        sessionId: string
    ): Promise<{ ok: true; externalRefs: import('@/types/api').ExternalRef[] }> {
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/external-refs/remove-primary`, {
            method: 'POST'
        })
    }

    async suggestSessionTitle(sessionId: string): Promise<SessionTitleSuggestionResponse> {
        return await this.request<SessionTitleSuggestionResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/title-suggestion`,
            { method: 'POST' }
        )
    }

    async updateSessionSummary(sessionId: string, text: string, titleLocked?: boolean): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/summary`, {
            method: 'PATCH',
            body: JSON.stringify({ text, titleLocked })
        })
    }

    async setSessionPinMode(sessionId: string, mode: 'none' | 'project' | 'global'): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/pin`, {
            method: 'PUT',
            body: JSON.stringify({ mode })
        })
    }

    async clearStaleSessionJob(sessionId: string, job: SessionJobObservation): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/jobs/${encodeURIComponent(job.key)}/clear-stale`, {
            method: 'POST', body: JSON.stringify({ runId: job.runId, startedAt: job.startedAt, heartbeatAt: job.heartbeatAt })
        })
    }

    async deleteSession(sessionId: string): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
            method: 'DELETE'
        })
    }

    /*
     * Session-attached long-running jobs (tiann/hapi#1404).
     *
     * `attachedJob` on a SessionSummary is only the primary (earliest-started)
     * running job. `primary` here is the same display projection; `primaryState`
     * is the liveness verdict a caller must use instead of reading
     * `primary.status` — `live` work, a `stale` record to clear, or `none`.
     * Nothing is swept before DELETE /sessions/:id: that route asks the live
     * question itself and answers 409 `attached_job_running`.
     *
     * This is not a display read: it is the erasure criterion, and its one caller
     * is `DeleteSessionDialog`, which asks it when it opens and offers to erase a
     * leftover record only for `stale` (2026-12-12 audit, B — Android's
     * `SessionStore.clearStaleAttachedJobs` is the same rule at the same moment).
     * So the answer must never be served from a cache: it holds for an instant,
     * computed on the hub's clock, and the client never recomputes it — a device
     * whose clock is off would otherwise agree with itself about a meter the hub
     * is still writing.
     */
    async listSessionJobs(sessionId: string, options?: { signal?: AbortSignal }): Promise<{
        jobs: AttachedJob[]
        /** Display only: the raw earliest-started `running` row, which may be a zombie. */
        primary: AttachedJob | null
        /** The criterion: `live` is work in progress, `stale` is a record to clear, `none` is nothing running. */
        primaryState: AttachedJobPrimaryState
    }> {
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/jobs`, options)
    }

    async deleteSessionJob(sessionId: string, jobKey: string): Promise<{ ok: true }> {
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/jobs/${encodeURIComponent(jobKey)}`, {
            method: 'DELETE'
        })
    }

    /*
     * Scratchlist v2 (tiann/hapi#893).
     *
     * The hub is the durable store; localStorage is demoted to an
     * offline cache. Mutations return the canonical entry so optimistic
     * updates can reconcile with the hub-stamped `updatedAt`.
     */

    async getScratchlist(sessionId: string, options?: { signal?: AbortSignal }): Promise<{
        entries: Array<{
            entryId: string
            text: string
            createdAt: number
            updatedAt: number
            attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
        }>
    }> {
        return await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist`,
            options
        )
    }

    async uploadScratchlistAttachment(
        sessionId: string,
        filename: string,
        content: string,
        mimeType: string
    ): Promise<{
        success: boolean
        attachment?: import('@hapi/protocol').ScratchlistAttachmentMetadata
        error?: string
        code?: string
    }> {
        return await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/upload`,
            {
                method: 'POST',
                body: JSON.stringify({ filename, content, mimeType }),
                // No wait of the page's: the file is as long on its way up as the line takes to carry it.
                timeoutMs: null
            }
        )
    }

    private async fetchBlobWithAuth(
        path: string,
        errorLabel: string,
        options?: RequestSignalOptions,
        attempt: number = 0,
        overrideToken?: string | null
    ): Promise<Blob> {
        const { signal, timeoutMs } = options ?? {}
        const waitMs = timeoutMs !== undefined ? timeoutMs : READ_REQUEST_TIMEOUT_MS
        const headers = new Headers()
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = overrideToken !== undefined
            ? (overrideToken ?? (liveToken ?? this.token))
            : (liveToken ?? this.token)
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        const requestOrigin = this.getActiveTransportOrigin()
        const wait = beginWait(signal, waitMs, true)
        // Set once the answer was noted with its status: the pool hears of a failed request once, not again as the error thrown for it.
        let failureNoted = false
        try {
            const response = await fetchThroughAuthProxy(
                this.buildUrl(path, requestOrigin),
                {
                    headers,
                    ...(wait.signal ? { signal: wait.signal } : {})
                }
            )
            // A 5xx is told to the pool once its body is read (below): whether it is the hub's own answer is in the body.
            if (!isTransportFailureStatus(response.status)) this.noteTransportResponse(requestOrigin, response.status)
            if (response.status === 401 && attempt === 0 && this.onUnauthorized) {
                wait.stopWaiting()
                const refreshed = await this.onUnauthorized()
                if (refreshed) {
                    this.token = refreshed
                    return await this.fetchBlobWithAuth(path, errorLabel, options, attempt + 1, refreshed)
                }
            }
            if (!response.ok) {
                if (isTransportFailureStatus(response.status)) {
                    // Told as `request` tells it, from the body: a 5xx with the hub's own error body is the hub answering,
                    // and the entry carried it.
                    const body = await response.text().catch(() => '')
                    this.noteFailedAnswer(requestOrigin, response.status, body)
                }
                failureNoted = true
                throw new ApiError(`${errorLabel} (${response.status})`, response.status)
            }
            return await response.blob()
        } catch (error) {
            const thrown = wait.gaveUp() ? new ApiTimeoutError('GET', waitMs as number) : error
            if (!failureNoted) this.noteTransportError(requestOrigin, thrown)
            throw thrown
        } finally {
            wait.stopWaiting()
        }
    }

    async fetchScratchlistAttachmentBlob(
        sessionId: string,
        attachmentId: string,
        options?: RequestSignalOptions
    ): Promise<Blob> {
        return await this.fetchBlobWithAuth(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/attachments/${encodeURIComponent(attachmentId)}`,
            'Failed to fetch scratchlist attachment',
            options
        )
    }

    /**
     * Inline image preview of one message attachment. Large previews are left
     * out of message pages (the hub marks them `hasPreview`) so a pasted
     * screenshot is not re-downloaded with every page refetch; this fetches
     * the bytes when the message scrolls into view.
     */
    async fetchMessageAttachmentPreviewBlob(
        sessionId: string,
        messageId: string,
        attachmentId: string,
        signal?: AbortSignal,
        options?: { timeoutMs?: number | null }
    ): Promise<Blob> {
        return await this.fetchBlobWithAuth(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}/preview`,
            'Failed to fetch attachment preview',
            { signal, timeoutMs: options?.timeoutMs }
        )
    }

    async deleteScratchlistAttachment(sessionId: string, attachmentId: string): Promise<void> {
        await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/attachments/${encodeURIComponent(attachmentId)}`,
            { method: 'DELETE' }
        )
    }

    async createScratchlistEntry(
        sessionId: string,
        body: {
            text: string
            entryId?: string
            createdAt?: number
            attachments?: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
        }
    ): Promise<{
        entry: {
            entryId: string
            text: string
            createdAt: number
            updatedAt: number
            attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
        }
    }> {
        return await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist`,
            {
                method: 'POST',
                body: JSON.stringify(body)
            }
        )
    }

    async updateScratchlistEntry(
        sessionId: string,
        entryId: string,
        text: string
    ): Promise<{
        entry: {
            entryId: string
            text: string
            createdAt: number
            updatedAt: number
            attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
        }
    }> {
        return await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/${encodeURIComponent(entryId)}`,
            {
                method: 'PUT',
                body: JSON.stringify({ text })
            }
        )
    }

    async deleteScratchlistEntry(sessionId: string, entryId: string): Promise<void> {
        await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/${encodeURIComponent(entryId)}`,
            { method: 'DELETE' }
        )
    }

    async fetchVoiceToken(options?: { customAgentId?: string; customApiKey?: string; voiceId?: string }): Promise<{
        allowed: boolean
        token?: string
        agentId?: string
        error?: string
    }> {
        return await this.request('/api/voice/token', {
            method: 'POST',
            body: JSON.stringify(options || {})
        })
    }

    async fetchVoices(): Promise<{ voices: Array<{ id: string; name: string; previewUrl: string; category: string }> }> {
        return await this.request('/api/voice/voices')
    }

    async sendVoiceTelemetry(event: {
        stage: string
        message: string
        sessionId?: string
        voiceId?: string
        language?: string
        details?: Record<string, unknown>
    }): Promise<void> {
        await this.request('/api/voice/telemetry', {
            method: 'POST',
            body: JSON.stringify(event)
        })
    }

    /** Return the current auth token (for WebSocket query-param auth). */
    getAuthToken(): string | null {
        return this.getToken ? this.getToken() : this.token
    }

    async fetchVoiceBackend(): Promise<{ backend: string | null; backends: string[] }> {
        return await this.request('/api/voice/backend')
    }

    async fetchTranscriptionProviders(): Promise<{ providers: TranscriptionProviderInfo[] }> {
        return await this.request('/api/voice/transcription/providers')
    }

    async fetchTranscriptionCredentials(): Promise<TranscriptionCredentialStatus> {
        return await this.request('/api/voice/transcription/credentials')
    }

    async updateTranscriptionCredentials(
        update: TranscriptionCredentialsUpdate
    ): Promise<TranscriptionCredentialStatus> {
        return await this.request('/api/voice/transcription/credentials', {
            method: 'PUT',
            body: JSON.stringify(update),
        })
    }

    async transcribeVoice(options: {
        file: File
        provider: TranscriptionProvider
        mode: TranscriptionMode
        language?: string
    }): Promise<{ text: string; language?: string }> {
        const form = new FormData()
        form.set('file', options.file)
        form.set('provider', options.provider)
        form.set('mode', options.mode)
        if (options.language) form.set('language', options.language)
        // No wait of the page's for the recording on its way up; the hub then gives the provider 120s.
        return await this.request('/api/voice/transcription', { method: 'POST', body: form, timeoutMs: null })
    }

    async fetchRealtimeTranscriptionToken(
        provider: 'openai' | 'elevenlabs' | 'deepgram',
        language?: string,
        signal?: AbortSignal
    ): Promise<{ token: string }> {
        return await this.request('/api/voice/transcription/realtime-token', {
            method: 'POST',
            signal,
            body: JSON.stringify({ provider, language })
        })
    }

    async fetchQwenToken(): Promise<{
        allowed: boolean
        wsUrl?: string
        error?: string
    }> {
        return await this.request('/api/voice/qwen-token', {
            method: 'POST',
            body: JSON.stringify({})
        })
    }

    async fetchGeminiToken(): Promise<{
        allowed: boolean
        apiKey?: string
        wsUrl?: string
        baseUrl?: string
        error?: string
    }> {
        return await this.request('/api/voice/gemini-token', {
            method: 'POST',
            body: JSON.stringify({})
        })
    }
}
