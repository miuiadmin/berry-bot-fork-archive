/**
 * Sync Engine for HAPI Telegram Bot (Direct Connect)
 *
 * In the direct-connect architecture:
 * - hapi-hub is the hub (Socket.IO + REST)
 * - hapi CLI connects directly to the hub (no relay)
 * - No E2E encryption; data is stored as JSON in SQLite
 */

import {
    isBotHubMessageLocalId, type SessionReadStateRequest, isKnownFlavor, matchesClaudeSessionId, isLiveLifecycleState, isSteeringSupportedForSession, MACHINE_CAPABILITIES, type LocalResumeTarget, type ResumableSession, type SessionEndReason } from '@hapi/protocol'
import {
    cliBinaryUpdatedOnDisk,
    isMachineCapabilitySkewed,
} from '@hapi/protocol/runnerCapabilities'
import type { AbortChunkedUploadResponse, AgentQuotasResponse, CursorChatStoreStatus, CursorMigrateOutcome, CursorMigrateToAcpRequest, InitChunkedUploadRequest, InitChunkedUploadResponse, MessageContextResponse, MessageDeliveryMode, MessagesResponse, QueuedStateResponse, RewindConversationErrorCode, SlashCommandsResponse, UploadChunkResponse } from '@hapi/protocol/apiTypes'
import type { DshHistoricalForkResponse } from '@hapi/protocol/apiTypes'
import { projectDshForkProof } from './dshForkProof'
import { FORK_PREVIEW_TAIL_ROWS, type ForkBoundary, type ForkBoundaryErrorCode, type ForkPreviewRequest, type ForkPreviewResponse, type ForkPreviewRow } from '@hapi/protocol/forkBoundary'
import type { UsageQueryAgent, UsageQueryAgentSettings, UsageQueryResult, UsageQuerySettingsResponse, UsageQueryTemplate } from '@hapi/protocol/usageQuery'
import type { DeleteMessageRequest, DeleteMessageResponse, DeleteMessagesRpcErrorCode, ForceStopOutcome, SteerQueuedMessageResponse } from '@hapi/protocol/schemas'
import { computeMessageDeletionClosure } from './messageDeleteClosure'
import type { SessionStopPreparationLease } from '@hapi/protocol/rpcMethods'
import type { ListLocalSessionsRpcResponse, LocalSessionFlavor } from '@hapi/protocol/localTranscript'
import type { CopilotReasoningEffortResponse, ImplementCodexPlanResult, KimiReasoningEffortResponse } from '@hapi/protocol/apiTypes'
import type { AgentFlavor, BackgroundTask, CodexCollaborationMode, CopilotAgentMode, DecryptedMessage, ExternalRef, PermissionMode, Session, SyncEvent } from '@hapi/protocol/types'
import type { AttachedJob, StreamBaselineEvent } from '@hapi/protocol'
import {
    getLiveReasoningStreamId,
    getReasoningStreamId,
    getTextLiveStreamId,
    getTextStreamId,
    hasConversationMessageContent,
    unwrapRoleWrappedRecordEnvelope
} from '@hapi/protocol/messages'
import {
    ActiveStreamBuffer,
    buildLegacyLiveSnapshotMessage,
    toStreamBaselineEvent,
    type ActiveStreamEntry
} from './activeStreamBuffer'
import { readAutoTitlePerTurnEnabled } from '../config/autoTitlePerTurn'
import { readAgentModelConfig, writeAgentModelConfig } from '../config/agentModelConfig'
import { AgentModelConfigCoordinator } from './agentModelConfigCoordinator'
import { ModelCatalogService, ModelUnavailableError } from './modelCatalogService'
import { parseDshModelValue, sourceIdOfCatalogRoute, stripClaude1mSuffix, type ModelCatalog, type ModelCatalogSource, type ModelCatalogStatusResponse, type ModelLaunchPlan } from '@hapi/protocol/modelCatalog'
import { canonicalGatewayId, keyHoldersOf } from '../config/modelCatalog'
import { namesACatalogModel, namesTheSameModel } from './modelCatalogPlans'
import type { ModelRelayService } from '../relay/modelRelay'
import type {
    AgentModelConfigMachineStatus,
    AgentModelConfigStatusResponse,
    ApplyAgentModelConfigResponse,
    InspectAgentModelConfigResponse,
    MachineAgentModelConfigReport,
    PreviewAgentModelConfigResponse,
    UpdateAgentModelConfigRequest,
} from '@hapi/protocol/agentModelConfig'
import type { RpcRegisterEvent } from '../socket/handlers/cli'
import { getConfiguration } from '../configuration'
import type { Server } from 'socket.io'
import { createHash, randomUUID } from 'node:crypto'
import type { BranchConversationRequest, BranchConversationResponse } from '@hapi/protocol/apiTypes'
import { branchSessionId, buildBranchPrompt } from './branchTranscript'
import type { Store, CancelQueuedMessageOptions, CancelQueuedMessageResult } from '../store'
import { isLockError } from '../store/lockError'
import type { StoredMessage } from '../store/types'
import type {
    MessageContentSearchMatch,
    SessionMessageContentSearchResult
} from '../store/messageContentSearch'
import type { HapiSessionExportResult } from '@hapi/protocol/sessionExport'
import type { RpcRegistry } from '../socket/rpcRegistry'
import { clearAgentTerminalBuffer } from '../socket/agentTerminalBuffer'
import type { SSEManager } from '../sse/sseManager'
import { CursorLegacyMigrator, type CursorLegacyMigratorOptions } from '../cursor/cursorLegacyMigrator'
import { toAttachedJob } from '../store/sessionJobs'
import {
    sessionTaskRunPreview,
    toSessionTask,
    toSessionTaskRun,
    type SessionTaskStore,
    type SessionTaskSummary,
    type StoredSessionTask
} from '../store/sessionTasks'
import {
    SESSION_TASK_MAX_ACTIVE_PER_SESSION,
    SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX,
    type CreateSessionTaskRequest,
    type SessionTask,
    type SessionTaskDeleteResponse,
    type SessionTaskRun,
    type UpdateSessionTaskRequest
} from '@hapi/protocol'
import { SessionTaskRunner, taskErrorCodeFor } from './sessionTaskRunner'
import type {
    CreateSessionTaskResult,
    DeleteSessionTaskResult,
    RunSessionTaskNowResult,
    UpdateSessionTaskResult
} from './sessionTaskTypes'
import { SessionWakeGate, type SessionWakeResult, type WakeableSession } from './sessionWakeGate'
import { getSessionName } from '../notifications/sessionInfo'
import { SessionReceiptService } from './sessionReceiptService'
import { BotService } from '../bots/botService'
import { taskFingerprint } from '../store/bots'
import { getPermissionModesForFlavor } from '@hapi/protocol/modes'
import type { PrepareBotHomeRequest, PrepareBotHomeResponse } from '@hapi/protocol'
import {
    buildJobTerminalWakePrompt,
    buildJobWakeLocalId,
    isTerminalJobStatus,
    waitUntilSessionActive,
} from './sessionJobWake'

import { isUserInputMessage } from '../store/sessionUserActivity'
import { EventPublisher, type SyncEventListener } from './eventPublisher'
import { MachineCache, type Machine } from './machineCache'
import {
    planRestartSessions,
    runBuildChanged,
    type MachineView,
    type RestartCandidate,
    type RestartPlan,
    type SessionView,
    type StaleJobMeter
} from './restartPlan'

/** What receipts and bots watch in a session; snapshotted before an in-place patch. */
type WatchedState = { thinking: boolean; active: boolean; requestIds: string[] | null }

/** The process a session's row named at a moment: what tells the one that was ended from the one that came after it. */
type ProcessOfRecord = { hostPid?: number; hostStartMarker?: string }

/** How far asking the runner to end a process got (see `endSessionProcess`). */
type EndAttempt = 'stopped' | 'already_gone' | 'refused' | 'unknown' | 'error'

/** What ending a session's process for a reopen came to (see `endProcessForReopen`). */
type EndForReopenResult = { ended: boolean; reason?: string }

/** What one session's restart came to ("restart all sessions"). */
export type RestartSessionOutcome = {
    outcome: 'restarted' | 'skipped' | 'failed'
    reason?: string
    code?: string
    ms: number
    beforeHostPid?: number
    afterHostPid?: number
}

/** One session of a restart run, as the run reports it. */
export type RestartRunResult = {
    sessionId: string
    machineId: string
    flavor: string
    status: 'queued' | 'ending' | 'resuming' | 'restarted' | 'skipped' | 'failed'
    reason?: string
    code?: string
    ms?: number
    beforeHostPid?: number
    afterHostPid?: number
}

/** A restart of many sessions, run in the hub's own process ("restart all sessions"). */
export type RestartRun = {
    runId: string
    namespace: string
    state: 'running' | 'done' | 'cancelled' | 'timed_out'
    total: number
    done: number
    startedAt: number
    finishedAt?: number
    results: RestartRunResult[]
}

/** A restart the hub refuses before it starts, with the code the route answers (409, 503). */
export class SessionRestartRefused extends Error {
    constructor(readonly code: string, message: string) {
        super(message)
        this.name = 'SessionRestartRefused'
    }
}
import { MessageService, type MessagePageRowHashes, type RetryIndeterminateMessageResult, type DeliverQueuedMessageNowResult } from './messageService'
import type { InlineImagePreview } from './attachmentPreviews'
import { createTitleSuggestionService, type TitleSuggestionService } from './titleSuggestion'
import { createInputTranslationService, type InputTranslationService } from './inputTranslation'
import { createPromptTitle } from './promptTitle'
import { resolveForkBoundary, resolveRewindBoundary, invokedTailSeq, type ResolvedBoundary } from './forkBoundary'
import { buildForkSessionSummary } from './forkSessionSummary'
import { isMachineSpawnPreallocatedStub } from '../store/sessions'
import {
    RpcGateway,
    RpcTargetMissingError,
    RunnerStopRpcError,
    type FileSearchOptions,
    type RpcCodexModel,
    type RpcCommandResponse,
    type RpcDeleteUploadResponse,
    type RpcGeneratedImageResponse,
    type RpcListDirectoryResponse,
    type RpcStatFilesResponse,
    type RpcListAgyModelsResponse,
    type RpcListPiModelsResponse,
    type RpcListClaudeModelsResponse,
    type RpcListCodexModelsResponse,
    type RpcListPiSessionsResponse,
    type RpcListOpencodeSessionsResponse,
    type RpcArchiveCodexSessionResponse,
    type RpcListCursorModelsResponse,
    type RpcListOpencodeModelsResponse,
    type RpcListOpencodeModelVariantsResponse,
    type RpcListGrokModelsResponse,
    type RpcListDshModelsResponse,
    type RpcListHermesModelsResponse,
    type RpcListZcodeModelsResponse,
    type RpcListCopilotModelsResponse,
    type RpcListKimiModelsResponse,
    type RpcListGrokReasoningEffortOptionsResponse,
    type RpcListOpencodeReasoningEffortOptionsResponse,
    type RpcCursorModel,
    type RpcCursorChatStoreStatus,
    type RpcOpencodeModel,
    type RpcPathExistsResponse,
    type RpcReadFileResponse,
    type RpcUploadFileResponse
} from './rpcGateway'
import { SessionCache } from './sessionCache'
import { ArchiveCleanupError } from './archiveCleanupError'
import { AutomaticTitleSuggestionService } from './automaticTitleSuggestion'
import { extractMessageEventType } from '../notifications/eventParsing'
import { SessionEnumerationCache } from './sessionEnumerationCache'
import { ingestNotifySummaryFromMessage } from './workGraphNotifyIngest'
import { MetadataSchema, type OpenCodeRewindOperation } from '@hapi/protocol/schemas'
import type { OpenCodeRewindReport } from '@hapi/protocol/apiTypes'
import { extractTodoWriteTodosFromMessageContent } from './todos'
import {
    readAutoBridgeTransientModelErrorsEnabled,
    writeAutoBridgeTransientModelErrorsEnabled
} from '../config/autoBridgeTransientModelErrors'
import { getSettingsFile, readSettingsOrThrowCached } from '../config/settings'

type PiResumeAttempt = NonNullable<NonNullable<Session['metadata']>['piResumeAttempt']>
type PtyResumeAttempt = NonNullable<NonNullable<Session['metadata']>['ptyResumeAttempt']>

export type { Session, SyncEvent } from '@hapi/protocol/types'
export type { Machine } from './machineCache'
export type { SyncEventListener } from './eventPublisher'
export type {
    RpcCodexModel,
    RpcCommandResponse,
    RpcDeleteUploadResponse,
    RpcGeneratedImageResponse,
    RpcListDirectoryResponse,
    RpcStatFilesResponse,
    RpcListAgyModelsResponse,
    RpcListPiModelsResponse,
    RpcListClaudeModelsResponse,
    RpcListCodexModelsResponse,
    RpcListPiSessionsResponse,
    RpcListCursorModelsResponse,
    RpcListOpencodeModelsResponse,
    RpcListOpencodeModelVariantsResponse,
    RpcListGrokModelsResponse,
    RpcListDshModelsResponse,
    RpcListHermesModelsResponse,
    RpcListZcodeModelsResponse,
    RpcListCopilotModelsResponse,
    RpcListKimiModelsResponse,
    RpcListGrokReasoningEffortOptionsResponse,
    RpcListOpencodeReasoningEffortOptionsResponse,
    RpcCursorModel,
    RpcCursorChatStoreStatus,
    RpcOpencodeModel,
    RpcPathExistsResponse,
    RpcReadFileResponse,
    RpcUploadFileResponse
} from './rpcGateway'
import type { SpawnPlanOutcome } from './rpcGateway'

export type ResumeSessionResult =
    | { type: 'success'; sessionId: string }
    | { type: 'error'; message: string; code: 'session_not_found' | 'access_denied' | 'no_machine_online' | 'resume_unavailable' | 'resume_failed' | 'rpc_target_missing' | 'engine_unresponsive'; rollbackSafe?: boolean }

export type ReopenSessionResult =
    | { type: 'success'; sessionId: string; resumed: boolean; cursorSessionProtocol?: 'acp' | 'stream-json' }
    | { type: 'error'; message: string; code: 'session_not_found' | 'access_denied' | 'no_machine_online' | 'resume_unavailable' | 'resume_failed' | 'metadata_conflict' | 'rpc_target_missing' | 'engine_unresponsive' }
    | { type: 'incomplete'; message: string; missing: [string, ...string[]] }

export type LocalResumeTargetResult =
    | { type: 'success'; target: LocalResumeTarget }
    | { type: 'error'; message: string; code: 'session_not_found' | 'access_denied' | 'resume_unavailable' }

export type LocalResumeTargetByAgentResult =
    | { type: 'success'; target: LocalResumeTarget | null; historical: boolean }
    | { type: 'error'; message: string; code: 'resume_unavailable' }

export type LocalResumePrepareResult =
    | { type: 'success'; revived: boolean }
    | { type: 'error'; message: string; code: 'session_not_found' | 'access_denied' | 'session_active' }

export type LocalHandoffResult =
    | { type: 'success' }
    | { type: 'error'; message: string; code: 'session_not_found' | 'access_denied' | 'already_local' | 'handoff_failed' | 'control_mode_not_applicable' }

export type ClearOpencodeSessionResult =
    | { type: 'success'; sessionId: string }
    | {
        type: 'error'
        message: string
        code: 'session_not_found' | 'access_denied' | 'clear_unavailable' | 'spawn_failed' | 'replacement_link_failed'
    }

export type CursorChatStoreStatusResult =
    | { type: 'success'; status: CursorChatStoreStatus }
    | { type: 'error'; message: string; code: 'session_not_found' | 'access_denied' | 'resume_unavailable' | 'no_machine_online' | 'probe_failed' }

function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null
}

/** Patch fields that do not apply to a task of this kind. */
function wrongTaskKindFields(task: StoredSessionTask, patch: UpdateSessionTaskRequest): string[] {
    const fields: string[] = []
    if (task.kind === 'repeat') {
        if (patch.items !== undefined) fields.push('items')
        return fields
    }
    if (patch.text !== undefined) fields.push('text')
    if (patch.maxRuns !== undefined) fields.push('maxRuns')
    return fields
}

/** The run limit is reached and nothing is pending: the task is over the moment the change lands. */
function endsAtOnce(task: Pick<StoredSessionTask, 'kind' | 'maxRuns' | 'runCount' | 'pendingLocalId'>): boolean {
    return task.pendingLocalId === null && task.kind === 'repeat' && task.maxRuns !== null && task.runCount >= task.maxRuns
}

/**
 * When a resumed task runs next. A task with a prompt pending is scheduled by
 * the acknowledgement instead (null). Otherwise now, except that a task
 * which has not run yet keeps its first-run time and a `queue` task keeps
 * its spacing from when the agent took its last prompt.
 */
function resumeRunAt(task: StoredSessionTask, intervalMs: number, now: number): number | null {
    if (task.pendingLocalId !== null) return null
    if (task.runCount === 0) return Math.max(now, task.startAt)
    if (task.kind === 'queue' && task.lastConsumedAt !== null) return Math.max(now, task.lastConsumedAt + intervalMs)
    return now
}

/**
 * How long a task's cancel waits for the CLI's answer. The queued-message
 * bar's cancel waits 2 s; a task's cancel is the user saying "this must
 * not go out", and the answer is the only proof that it will not, so it
 * waits a little longer (3 s). One attempt, no retry: a second ask would be
 * answered `not-found` by a wrapper that removed the item on the first, and
 * `not-found` is no proof (some flavours answer false while they hold it).
 */
export const SESSION_TASK_CANCEL_PROBE_MS = 3000
/** The follow-up of an unconfirmed cancel asks a CLI that is there now with this budget. */
export const SESSION_TASK_CANCEL_FOLLOW_UP_PROBE_MS = 2000
/**
 * How long the hub keeps asking a CLI that is in the room about a prompt a
 * task cancelled without its confirmation. The time counts from the first
 * tick on which a CLI is there: one that is away (its machine is offline,
 * its socket is down) is asked when it comes back, however long that takes.
 * After that the history row keeps its marker and nothing more is asked.
 */
export const SESSION_TASK_CANCEL_FOLLOW_UP_MS = 2 * 60_000
export type { ForceStopOutcome }
/** What every history action says while an OpenCode rewind is unresolved. */
export const OPENCODE_REWIND_PENDING_MESSAGE = 'OpenCode rewind requires reconciliation'

/**
 * How long the hub waits for a CLI to acknowledge an Abort. It was the
 * general RPC timeout (30 s), which a request going nowhere made the user
 * wait out with nothing said.
 */
export const ABORT_RPC_TIMEOUT_MS = 8_000
/** A forced stop asks the agent once more to stop, and gives it this long to show that it has. */
const FORCE_STOP_ABORT_TIMEOUT_MS = 3_000
const FORCE_STOP_ABORT_GRACE_MS = 1_500
/**
 * What the hub waits for the runner in all: it ends a process with SIGTERM
 * and, 2 s later, SIGKILL, and proving a whole tree is gone takes a little
 * longer. The ask by session id and the one by process share it.
 */
const FORCE_STOP_STOP_TIMEOUT_MS = 12_000
/**
 * After the runner says the process is gone, the CLI's socket leaves (its last
 * writes have landed by then: they are handled before its going is). A socket
 * that stays is one whose connection went quiet with the process: nothing more
 * comes on it, so it is not waited for long.
 */
const FORCE_STOP_SOCKET_LEAVE_TIMEOUT_MS = 1_500
const FORCE_STOP_SETTLE_MS = 200
/** When to look once more for an archive the CLI wrote on its way out. */
const FORCE_STOP_UNARCHIVE_RECHECK_MS = [5_000, 12_000]
/** How long the sweep waits before asking again about a session whose machine's build and own key have not changed. */
const IDLE_DSH_RECYCLE_LOOK_MS = 60_000
/** How many restarts of sessions this hub keeps the result of: a page reads the run of the moment, and the last few. */
export const RESTART_RUNS_KEPT = 20
/** A finished run is kept this long for a page that is still polling it, however many came after. */
const RESTART_RUN_KEEP_MS = 30 * 60_000
/**
 * How long a run this hub has dropped from `restartRuns` is still answered for.
 *
 * A run is dropped for its age and count, and a page that was polling it (a
 * phone that slept through the end, a tab left open) then asked about a run id
 * the hub had never heard of: `404 run_not_found` reads as "this run never
 * existed", and the page retried a run that had been over for half an hour —
 * 1 s → 2 s → 4 s → 8 s → 16 s, then "keep watching" a run with no results
 * (2026-12-11 audit, R2-01). A tombstone says the run ended and hands back what
 * came of it: `410 Gone` with the run, not a 404. One hour past the drop is
 * longer than any polling client waits and shorter than the next deployment.
 */
const RESTART_TOMBSTONE_KEEP_MS = 60 * 60_000
/** How many dropped runs are remembered by id; the oldest goes first. */
const RESTART_TOMBSTONES_KEPT = 20
/** How many times the restart's own mark on a session's row is tried past a lost version race. */
const RESTART_MARK_ATTEMPTS = 5

/**
 * What each machine has shown about the operating system's permission, by build
 * (`permissionWitnessIndex`): machine id → build (`any` for a session that cannot
 * say one) → how many sessions are witnesses of it.
 */
type PermissionWitnessIndex = Map<string, Map<string, number>>
/**
 * How a caller that asks the permission question of many sessions gets its index:
 * built once per run or per sweep round, on the first session that needs it
 * (2026-12-11 audit, R2-04 — it was built per question, and asked twice per
 * restart: O(restarts × sessions) for one run).
 */
type PermissionWitnessSource = () => PermissionWitnessIndex

/**
 * How often the inactivity tick settles the job meters of supervisors that are
 * gone. Twelve ticks of five seconds: once a minute, at the same rate the
 * session's own supervisor writes them.
 */
export const STALE_JOB_SETTLE_TICKS = 12
/**
 * How long after this hub ended a session's process an end report for that
 * session may still be the last word of the process that was ended rather than
 * the report of the one that came. Past this, a report is taken at its word: a
 * session that really ends an hour later is not a late echo.
 */
const ENDED_PROCESS_ECHO_MS = 60_000
/** How long a stop the hub could only record stays armed: it is sent again when the session reports running. */
const PENDING_ABORT_TTL_MS = 10 * 60_000
const STOP_POLL_MS = 50

export type ForceStopResult = {
    outcome: ForceStopOutcome
    /** How many scheduled tasks of the session were paused because their prompt was still waiting. */
    pausedTasks: number
}
type ForceStopUnderWay = {
    /** When the runner was asked to end the process (0 until then). */
    askedAt: number
    /** The runner confirmed the process is gone. */
    processEnded: boolean
    /** The session reported alive since then: a new run of it. */
    resumed: boolean
    /** The CLI reported the end of its session itself: that report ran the full end of the session. */
    reportedEnd: boolean
    /** What the runner answered the ask by the session's id, and whether it was asked by the process's number too. */
    lastStatus?: 'stopped' | 'already_gone' | 'still_alive' | 'unknown'
    askedByPid?: boolean
}
type ForceStopMemory = {
    /** Coalesce concurrent force-stop requests: retries cannot end a session twice. */
    requests: Map<string, Promise<ForceStopResult>>
    /** A forced stop under way, per session. */
    stopping: Map<string, ForceStopUnderWay>
    /** A stop the hub could only record, per session: when it was armed. Sent again when the session reports running. */
    pendingAbortArmedAt: Map<string, number>
    pendingAbortTimers: Map<string, ReturnType<typeof setTimeout>>
    /** Sessions whose Abort is under way inside a keepalive: nothing queued is replayed to them meanwhile (the Abort it waits for). */
    abortBeforeReplay: Map<string, symbol>
    /** Tasks held while their session is offline after a stop the hub could not finish (task id → session id). */
    offlineTaskHolds: Map<string, string>
    /** Sessions that may still receive the archive a CLI writes on its way out, and until when: it is undone. */
    undoCliArchiveUntil: Map<string, number>
}

/**
 * A task prompt cancelled without a CLI confirming it holds no copy. The hub
 * asks again on its tick while a CLI is in the room, until the CLI answers
 * or has been there for `SESSION_TASK_CANCEL_FOLLOW_UP_MS`. The run row
 * carries `cancel_unconfirmed` meanwhile, so the list survives a hub restart.
 */
type CancelFollowUp = {
    /** The task's session: the run row lives there, and the change is announced to it. */
    sessionId: string
    /** Where the prompt lives (an unfinished OpenCode /clear may have redirected it). */
    promptSessionId: string
    localId: string
    /** When a CLI was first seen in the room; null until then. */
    cliSeenAt: number | null
    /** A probe is under way: the tick leaves it alone. */
    probing: boolean
}

/** The task and the run a task prompt's localId names (`hapi-task:<taskId>:<n>`). */
function taskPromptOf(localId: string): { taskId: string; runNumber: number } | null {
    if (!localId.startsWith(SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX)) return null
    const rest = localId.slice(SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX.length)
    const separator = rest.lastIndexOf(':')
    const runNumber = Number(rest.slice(separator + 1))
    const taskId = rest.slice(0, separator)
    if (separator <= 0 || taskId === '' || !Number.isInteger(runNumber) || runNumber < 1) return null
    return { taskId, runNumber }
}

/** What became of a task's waiting prompt when the hub asked the CLI to drop it. */
type WaitingPromptCancel =
    /** The hub's row is gone; `confirmed` says the CLI itself dropped its copy. */
    | { type: 'cancelled'; confirmed: boolean }
    | { type: 'invoked'; invokedAt: number }
    /** The CLI did not answer, or answered that it cannot say: the row waits in the queued-message bar. */
    | { type: 'unconfirmed' }

function normalizeUserMessageText(value: string): string | undefined {
    const text = value.trim().replace(/\s+/g, ' ')
    return text.length > 0 ? text : undefined
}

type BotDeliveryRetry = {
    /** Messages of the hub's that are not in the session's transcript yet. */
    unstored: Array<{ text: string; localId: string }>
    /** Starts tried for the messages that are stored. */
    wakeAttempts: number
    /** Tries to store that failed for a reason other than a held transcript; to keep the log quiet. */
    storeFailures: number
    timer: ReturnType<typeof setTimeout> | null
}

/**
 * Delay before each retry of a bot message the hub could not hand over: the
 * first ones are short because a history action holds the transcript only
 * for seconds; the last one repeats. After `BOT_DELIVERY_RETRY_MAX_ATTEMPTS`
 * the hub stops trying and waits for the machine to report in instead (the
 * message stays queued either way). The wake gate spaces out its own
 * attempts on top of this.
 */
const BOT_DELIVERY_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000]
const BOT_DELIVERY_RETRY_MAX_ATTEMPTS = 20
/** Tests shorten the waits; anything else leaves them as they are. */
let botDeliveryRetryDelaysOverride: readonly number[] | null = null
/** Test seam: one delay for every retry of a bot message. Pass null to restore them. */
export function setBotWakeRetryDelayForTests(delayMs: number | null): void {
    botDeliveryRetryDelaysOverride = delayMs === null ? null : [delayMs]
}

/** `sendMessage` while a rewind, fork or resume holds the session's transcript. */
export function isTranscriptHeldError(error: unknown): boolean {
    return error instanceof Error && error.message === 'Conversation history action already in progress'
}

/**
 * Work a session is doing that its `thinking` flag may not show, in the two
 * kinds receipts care about. `blocked`: it is waiting on a request or on a
 * tool call still running, and cannot go on by itself. `background`: it left
 * work running in the background, which can outlast its turn.
 */
function sessionWork(session: Session): { blocked: boolean; background: boolean } {
    return {
        blocked: Object.keys(session.agentState?.requests ?? {}).length > 0 || session.derivedToolWork === true,
        background: (session.backgroundTasks?.length ?? 0) > 0
    }
}

/** Whether two id lists name the same set, whatever their order. */
function sameIds(a: readonly string[], b: readonly string[]): boolean {
    if (a.length !== b.length) return false
    const seen = new Set(a)
    for (const id of b) {
        if (!seen.has(id)) return false
    }
    return true
}

function extractUserMessageText(content: unknown): string | undefined {
    if (typeof content === 'string') {
        return normalizeUserMessageText(content)
    }

    if (Array.isArray(content)) {
        const parts = content
            .map((block) => {
                const record = asRecord(block)
                return record?.type === 'text' && typeof record.text === 'string'
                    ? record.text
                    : null
            })
            .filter((text): text is string => text !== null)
        return normalizeUserMessageText(parts.join(' '))
    }

    const record = asRecord(content)
    if (record?.type === 'text' && typeof record.text === 'string') {
        return normalizeUserMessageText(record.text)
    }

    return undefined
}

function extractClaudeUserMessageTextFromAgentOutput(content: unknown): string | undefined {
    const record = asRecord(content)
    if (record?.type !== 'output') return undefined

    const data = asRecord(record.data)
    if (data?.type !== 'user') return undefined

    const message = asRecord(data.message)
    if (message?.role !== 'user') return undefined

    return extractUserMessageText(message.content)
}

/**
 * A session exchanging messages is alive, full stop. Heartbeats ride a
 * separate channel that can stall independently of message delivery
 * (half-open sockets after NAT state timeouts, dropped volatile packets).
 * Message ingest therefore re-touches session liveness, but no more often
 * than this — steady streaming must not spam session-updated broadcasts.
 */
const MESSAGE_LIVENESS_RETOUCH_MS = 5_000

function ownsDurableDelivery(flavor: string | null | undefined): boolean {
    return flavor === 'opencode' || flavor === 'claude' || flavor === 'dsh'
}

export class SyncEngine {
    private readonly archiveRequests = new Map<string, Promise<void>>()
    // KillSession's beforeKill drain completes before the CLI's async cleanup
    // closes the session socket, so a runner prepare-stop that loses that race
    // can still be honored for the exact killed generation while its archive
    // is in flight.
    private readonly archiveDrainedGenerations = new Map<string, { machineId: string; pid: number; processStartMarker: string }>()
    /**
     * What the hub remembers per session about stopping it. Lazily built like
     * the task runner: a test may build the engine from its prototype, and
     * nothing but a stop or a keepalive reaches for this.
     */
    private stopMemory: ForceStopMemory | null = null
    private get stops(): ForceStopMemory {
        this.stopMemory ??= {
            requests: new Map(),
            stopping: new Map(),
            pendingAbortArmedAt: new Map(),
            pendingAbortTimers: new Map(),
            abortBeforeReplay: new Map(),
            offlineTaskHolds: new Map(),
            undoCliArchiveUntil: new Map()
        }
        return this.stopMemory
    }
    /** Waits inside a forced stop, in ms. Tests shorten them. */
    readonly forceStopWaits = {
        abortGraceMs: FORCE_STOP_ABORT_GRACE_MS,
        settleMs: FORCE_STOP_SETTLE_MS,
        socketLeaveMs: FORCE_STOP_SOCKET_LEAVE_TIMEOUT_MS,
    }
    private readonly eventPublisher: EventPublisher
    private readonly sessionCache: SessionCache
    private readonly machineCache: MachineCache
    private agentModelConfigCoordinator: AgentModelConfigCoordinator | null = null
    private get agentModelConfig(): AgentModelConfigCoordinator {
        this.agentModelConfigCoordinator ??= new AgentModelConfigCoordinator({
            readConfig: async () => {
                const dataDir = this.resolveSettingsDataDir()
                return dataDir ? await readAgentModelConfig(dataDir) : null
            },
            listMachines: () => this.machineCache.getMachinesByNamespace('default'),
            getMachine: (machineId) => this.machineCache.getMachine(machineId),
            applyToMachine: (machineId, request) => this.rpcGateway.applyAgentModelConfig(machineId, request),
            // What the machine's agents offer may have moved with the file that was
            // just written; the hub's cached model lists for it are from before.
            onApplied: (machineId, response) => {
                const changed = Object.values(response.flavors).some((result) => result && result.changedKeys.length > 0)
                if (changed) {
                    this.modelListCache.release(machineId)
                }
            },
            // The hub's start waits for the catalog; this is the belt to that braces: never answered before it is read.
            catalogActive: () => this.modelCatalog.ensureLoaded().then(() => this.modelCatalog.present),
        })
        return this.agentModelConfigCoordinator
    }
    private modelCatalogService: ModelCatalogService | null = null
    private modelRelay: ModelRelayService | null = null
    /**
     * The catalog's gateways as they last were — id → where each lives and
     * which machines hold its key — so that a change to the catalog can be
     * told apart from a read that changed nothing. Null until the first answer.
     */
    private catalogGateways: Map<string, string> | null = null
    /** Looks at running sessions after a change to the catalog, one change at a time. */
    private catalogChangeTail: Promise<void> = Promise.resolve()
    /** Calls between runners: the hub's entry and the runners' relay sockets. The catalog tells it its gateways; sessions' tokens are its to give and withdraw. */
    setModelRelay(relay: ModelRelayService): void {
        this.modelRelay = relay
        this.modelCatalogService?.setRelay(relay)
        // Rows from before the hub wrote gateways on them: the relay's tokens say which gateway each session was calling. Once the catalog is read.
        void this.backfillGatewaysFromRelay().catch(() => undefined)
    }
    getModelRelay(): ModelRelayService | null {
        return this.modelRelay
    }

    /** A gateway of the catalog as it stands: where it lives and who holds its key, for both agents. */
    private static gatewayKey(catalog: ModelCatalog, source: ModelCatalogSource): string {
        const holders = [...new Set([...keyHoldersOf(catalog, source.id, 'claude'), ...keyHoldersOf(catalog, source.id, 'dsh')])].sort()
        return `${source.baseUrl}|${holders.join(',')}`
    }

    /**
     * The sessions whose running process the hub started from a plan of the
     * catalog. Such a process says of itself — in a second write, a moment
     * after its first metadata — whether it can use a plan (`modelCatalogLaunch`,
     * `modelRelay`); a pick that comes before that is waited for. A process the
     * hub gave no plan (a terminal's, one from before a restart of the hub, one
     * of an old build) is taken at its word whenever it spoke. Forgotten when
     * the process ends; not kept across a restart of the hub.
     */
    private readonly plannedProcesses = new Set<string>()
    /**
     * dsh sessions whose process of an earlier build this hub's run already tried to open again for the build
     * its machine's runner is of — once per build, whatever came of it (see `earlierDshProcess`).
     */
    private readonly dshProcessesReplaced = new Map<string, string>()
    /** The opening again of a dsh session under way, from the sweep or from a message or a pick: a message or a pick for that session waits for it. */
    private readonly inFlightDshRecycles = new Map<string, Promise<boolean>>()
    private idleDshRecycleInFlight = false
    private lastIdleDshRecycleAt = 0
    private stopped = false
    /**
     * When the sweep of idle dsh sessions (`sweepIdleDshRecycles`) first saw each dsh session with nothing
     * going on. A keepalive says when a session was heard of, not when it last did something — `thinkingAt`
     * is the keepalive's own time, and comes every ten seconds — so how long a session has been idle is
     * kept here, from what the sweep sees, and not read off the row.
     */
    private readonly dshIdleSince = new Map<string, number>()
    /** How many times opening a session again failed (runner would not end its process, or it did not come back), and when it may be tried again: a failure is not tried again at once, and each one waits longer (see `noteDshRecycleFailure`). */
    private readonly dshRecycleAttempts = new Map<string, number>()
    private readonly dshRecycleRetryAt = new Map<string, number>()
    /** When each session was last looked at by the sweep, and for what — so a machine's build or a session's own key that has not changed is not asked again each round. */
    private readonly dshRecycleLookedAt = new Map<string, { key: string; at: number }>()
    /**
     * The sweep that opens long-idle dsh sessions of an earlier build again while nobody writes to them
     * (`sweepIdleDshRecycles`): how long a session must have been idle, how long between two, how long one
     * sweep may take before it is let go of (what it waits for is bounded on the other side, and a wait that
     * somehow is not must not hold every later one back), and that none is made in the first minute after the
     * hub's start — the sessions' processes are still coming back to it then, and one whose connection is in
     * flight is not judged. The clock is the hub's.
     */
    readonly idleDshRecycleConfig = {
        minIdleMs: 120_000,
        cooldownMs: 15_000,
        sweepTimeoutMs: 90_000,
        notBefore: Date.now() + 60_000,
        now: () => Date.now(),
    }
    /**
     * "Restart all sessions": the runs of this hub's process, by id, and which one is running for a namespace (one at a
     * time — a second request for the same namespace is refused, not queued: two runs would end each other's processes).
     * `lastRestartAt` is when a session was last restarted, so that a session is not restarted twice in a breath.
     */
    private readonly restartRuns = new Map<string, RestartRun>()
    /**
     * The runs this hub is no longer keeping but still remembers the end of, by
     * id: what a page that was polling one is answered with — `410 Gone` and the
     * run — instead of a `404` that reads as "no such run" and sets it off
     * retrying a run that ended half an hour ago (2026-12-11 audit, R2-01).
     */
    private readonly restartTombstones = new Map<string, RestartRun>()
    private readonly restartRunByNamespace = new Map<string, string>()
    private readonly lastRestartAt = new Map<string, number>()
    /**
     * A restart of one session under way, whoever asked for it (the route of a
     * single restart, a run of many, the recovery a hub start owes): a second
     * caller joins it instead of ending the same process a second time, and a
     * message or a pick for the session waits for it the way it waits for a
     * recycle (`inFlightDshRecycles`). Two ends of one process is what leaves a
     * session with none — 2026-12-11 audit, and the reason `lastRestartAt`'s
     * 30-second interval was never enough (a restart takes longer than that).
     */
    private readonly restartInFlight = new Map<string, Promise<RestartSessionOutcome>>()
    /** How many restarts of a run are in flight: the namespace stays taken until they are done, cancelled or not. */
    private readonly restartRunActive = new Map<string, number>()
    /**
     * The end of a session's process under way (see `endProcessForReopen`): one
     * path ends one process. Taken before any await, because two paths can both
     * pass the gates and then both ask the runner (2026-12-11 audit).
     */
    private readonly endsInFlight = new Set<string>()
    /**
     * The process this hub ended, per session, with when: an end report that
     * arrives after it — the last word of a process that is already gone — is
     * not the report of the process that came after it, and must not withdraw
     * the new process's relay token or put its row away (`handleSessionEnd`).
     */
    private readonly endedProcesses = new Map<string, ProcessOfRecord & { at: number }>()
    /**
     * A restart of one session or of many: how long a session's process is waited for to come back in a process of the
     * build the runner starts now, how often it is looked at, how many run at once (per machine and in the whole run),
     * how long a run may take (a per-session budget for a run of any size, plus headroom), how close two restarts of the
     * same session may be, and how long after a hub start the sessions a previous process was restarting are looked at
     * (its processes are still coming back to it then) and within how long they are taken as owed at all.
     */
    readonly restartConfig = {
        processCameMs: 15_000,
        pollMs: 250,
        perMachine: 2,
        global: 3,
        perSessionBudgetMs: 29_000,
        /** Called as each session of a run is taken: a test moves the machine under the run here, and nothing else does. */
        beforeCandidate: undefined as ((candidate: RestartCandidate) => void) | undefined,
        runHeadroomMs: 60_000,
        minIntervalMs: 30_000,
        startGraceMs: 60_000,
        interruptedWindowMs: 600_000,
        startedAt: Date.now(),
        now: () => Date.now(),
    }
    /** The token of the last plan a session's process took, per session: a token minted for a push nothing took is withdrawn, unless a plan carrying it was taken in the same moment. */
    private readonly tokensDelivered = new Map<string, string>()
    /** Where every gateway the catalog has had lives, and which machines held its key — by id, kept across the catalog being switched off, so that a gateway read again under a new id is known for the old one. */
    private readonly gatewayAddresses = new Map<string, string>()
    private readonly gatewayHolders = new Map<string, string>()

    /** Resolves once every look at running sessions owed to a change of the catalog has been done (the hub's tests wait on it). */
    whenCatalogChangesSettled(): Promise<void> {
        return this.catalogChangeTail
    }

    /** The catalog changed on disk: the pickers are answered from it from now on, and running sessions are looked at. */
    private noteCatalogChanged(catalog: ModelCatalog | null): void {
        // The lists are answered from the catalog for a machine whoever's session asks: dropped for every machine.
        for (const machine of this.machineCache.getMachines()) {
            this.modelListCache.release(machine.id)
        }
        this.catalogChangeTail = this.catalogChangeTail.then(() => this.refreshRunningPlans(catalog)).catch(() => undefined)
    }

    /**
     * The catalog changed under the hub's running sessions. A session whose
     * process was started from an earlier answer of the catalog goes on using
     * that: through the hub's entry, a call to a gateway that moved (a new id
     * for its address) or went is refused until the session is reopened, and
     * a session on a gateway whose key its machine holds goes on calling the
     * old address. So a session the change reaches is given the plan for the
     * model it is on once more — the way a model switch gives it one — and
     * when that cannot be (the plan would move it elsewhere, or its process
     * cannot be given a plan) its row says the plan it runs on is from before
     * the change, until it is reopened. A read that changed nothing, a
     * machine coming or going, touch nothing: only a gateway that moved, lost
     * every key holder or was removed does.
     */
    private async refreshRunningPlans(catalog: ModelCatalog | null): Promise<void> {
        const before = this.catalogGateways
        const sources = new Map((catalog?.sources ?? []).map((source) => [source.id, source] as const))
        const keys = new Map([...sources].map(([id, source]) => [id, SyncEngine.gatewayKey(catalog!, source)] as const))
        for (const source of sources.values()) this.gatewayAddresses.set(source.id, source.baseUrl)
        for (const [id, key] of keys) {
            const holders = key.split('|')[1]
            if (holders) this.gatewayHolders.set(id, holders)
        }
        // Switched off: the table of before is kept. The catalog read again has every gateway under a new id, and the
        // table is what tells which new one each old one is — for the rows that still record the old one.
        if (catalog) this.catalogGateways = keys
        // What changed since the answer before: nothing to say after the hub's start (there is no before).
        const changed = before ? new Set([...before].filter(([id, key]) => keys.get(id) !== key).map(([id]) => id)) : null
        // A session of any namespace can run on one of the catalog's machines (the runners are the default namespace's; the sessions are not all its).
        for (const session of this.sessionCache.getSessions()) {
            const flavor = session.metadata?.flavor
            if (flavor !== 'claude' && flavor !== 'dsh') continue
            // The gateway the session records, as the catalog names it now: one merged away is the one that stayed, for the session's agent.
            const recorded = session.metadata?.modelSourceId ?? null
            const sourceId = recorded && catalog ? canonicalGatewayId(catalog, recorded, flavor) : recorded
            // A session whose row says the plan it runs on is from before a change is given the plan of now whatever changed:
            // what it needs may have come back with this change (or with the hub's restart).
            const stale = session.metadata?.modelPlanStale !== undefined
            // A gateway that moved is a new id, and the one that took over what the session records is that move: it reaches the session, new to the table of before or not.
            const takenOver = sourceId !== null && sourceId !== recorded && sources.has(sourceId)
            // Every remote gateway is a route of a dsh session's process, so any change reaches it; a Claude session's is the one it is on.
            if (sourceId ? !(takenOver || changed?.has(sourceId)) : flavor !== 'dsh') {
                if (!stale) continue
            } else if (catalog && (takenOver || (changed && before))) {
                // A session that records a gateway that moved — running or not — is pointed at the one that took it over (the
                // catalog keeps the old id as a former one of it), else at the one its machine holds now; the row says so,
                // and a restart of the hub does not undo it.
                const movedTo = takenOver ? sourceId : this.gatewayMovedTo(before!, catalog, sources, recorded!)
                if (movedTo) this.sessionCache.setModelSourceId(session.id, movedTo)
            }
            if (!session.active || session.metadata?.capabilities?.modelRelay !== true || !session.metadata.machineId) continue
            const outcome = await this.pushCurrentPlan(session.id, false)
            // A session that runs on another model than its own (a replacement on the machine's own gateway) is not reached by the change,
            // and with the catalog gone there is nothing it runs on that is from before: no note for it either way.
            const onAnotherModel = session.metadata?.modelFallback !== undefined
            if (outcome === 'pushed') {
                this.sessionCache.setModelPlanStale(session.id, null)
            } else if (outcome !== 'no-process' && outcome !== 'not-its-model' && outcome !== 'own-gateway' && !(onAnotherModel && outcome === 'no-plan')) {
                const reasonCode = outcome === 'refused' ? 'push-failed' : 'gateway-changed'
                // Said once, when the note is new: not silence, and not a line per change either.
                if (session.metadata?.modelPlanStale === undefined) {
                    console.warn(`[MODEL CATALOG] session ${session.id} runs on a plan from before a change of the catalog and could not be given the one of now (${reasonCode}); it takes a reopen`)
                }
                this.sessionCache.setModelPlanStale(session.id, { reasonCode, at: Date.now() })
            }
        }
    }

    /**
     * Running sessions whose row says the plan they run on is from before a
     * change of the catalog are given the plan of now, the way a change that
     * reaches them gives it: what they need may be back — a machine that holds
     * a key is online again, wherever the session runs. One at a time with the
     * other looks at running sessions.
     */
    private refreshStalePlans(): void {
        this.catalogChangeTail = this.catalogChangeTail.then(async () => {
            for (const session of this.sessionCache.getSessions()) {
                if (session.metadata?.modelPlanStale === undefined || !session.active) continue
                await this.pushCurrentPlan(session.id, false).catch(() => undefined)
            }
        }).catch(() => undefined)
    }

    /**
     * The gateway a moved one is now: the old one lost every machine that
     * held its key, and exactly one gateway that is new to the catalog is
     * held by one of those machines. Null when it is not one gateway's move.
     */
    private gatewayMovedTo(before: Map<string, string>, catalog: ModelCatalog | null, sources: Map<string, ModelCatalogSource>, oldId: string): string | null {
        const former = (before.get(oldId) ?? '').split('|')[1]?.split(',').filter(Boolean) ?? []
        if (!catalog || former.length === 0) return null
        const moved = [...sources.values()].filter((source) => !before.has(source.id)
            && [...keyHoldersOf(catalog, source.id, 'claude'), ...keyHoldersOf(catalog, source.id, 'dsh')].some((holder) => former.includes(holder)))
        return moved.length === 1 ? moved[0]!.id : null
    }
    /** One model list for every machine: reads each runner's gateways, keys and models, answers its pickers and says what its sessions start with. */
    private get modelCatalog(): ModelCatalogService {
        if (!this.modelCatalogService) {
            this.modelCatalogService = new ModelCatalogService({
                dataDir: () => this.resolveSettingsDataDir(),
                collect: (machineId, request) => this.rpcGateway.collectModelSetup(machineId, request),
                relay: this.modelRelay ?? undefined,
                probe: (machineId, request) => this.rpcGateway.probeModelSources(machineId, request),
                listMachines: () => this.machineCache.getMachinesByNamespace('default'),
                getMachine: (machineId) => this.machineCache.getMachine(machineId),
                getSession: (sessionId) => this.sessionCache.getSession(sessionId),
                // The pickers are answered from the catalog from now on; a list cached from a runner is from before.
                onCatalogChanged: (change) => this.noteCatalogChanged(change.catalog),
            })
            this.rpcGateway.setSpawnLaunchPlanner((context) => this.modelCatalog.planFor(context))
        }
        return this.modelCatalogService
    }
    getModelCatalog(): ModelCatalogService {
        return this.modelCatalog
    }
    private readonly messageService: MessageService
    private readonly titleSuggestionService: TitleSuggestionService
    private readonly inputTranslationService: InputTranslationService
    private readonly automaticTitleSuggestionService: AutomaticTitleSuggestionService
    /** Completed turns whose final chat message may still be in transit. */
    private readonly titleTurnCompletedIds = new Set<string>()
    private readonly rpcGateway: RpcGateway
    private inactivityTimer: NodeJS.Timeout | null = null
    /** Sessions that emitted `session-ready` (Cursor ACP or validated Pi get_state). */
    private readonly sessionReadyIds = new Set<string>()
    /** Same-ID PTY rows with a resume currently in flight. */
    private readonly ptyResumeInFlightIds = new Set<string>()
    /** PTY rows kept fail-closed after a metadata write/clear failure. */
    private readonly ptyResumeQuarantinedIds = new Set<string>()
    /** Original Pi rows with a native resume currently in flight. */
    private readonly piResumeInFlightIds = new Set<string>()
    /** Pi rows whose runner child could not be confirmed terminated. */
    private readonly piResumeQuarantinedIds = new Set<string>()
    /** Unexpected version-skew temp child -> original row whose retry is blocked until child ends. */
    private readonly piUnexpectedTempOriginalIds = new Map<string, string>()
    /** Serialize scratchlist uploads per session so disk-byte caps cannot race. */
    private readonly scratchlistUploadTails = new Map<string, Promise<unknown>>()
    /** Coalesce duplicate clear requests so retries cannot spawn two fresh sessions. */
    private readonly opencodeClearTails = new Map<string, Promise<ClearOpencodeSessionResult>>()
    /** Coalesce concurrent resume/reopen requests so parallel callers share in-flight startup. */
    private readonly resumeTails = new Map<string, Promise<ResumeSessionResult>>()
    private readonly reopenTails = new Map<string, Promise<ReopenSessionResult>>()
    /** Serialize fork/rewind per session so concurrent native rollbacks cannot stack. */
    private readonly historyActionsInFlight = new Set<string>()
    /** Track Claude rewind RPCs in flight on this hub process so live metadata writes wait for the RPC outcome. */
    private readonly claudeRewindRpcsInFlight = new Map<string, string>()
    /** Pending #1489 wake retries after recoverable pre-delivery failures. */
    private readonly jobTerminalWakeRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()
    private readonly jobTerminalWakeRetryAttempts = new Map<string, number>()
    /** Debounced scan of DB-pending wakes after runner recovery / hub start. */
    private jobWakeRequeueTimer: ReturnType<typeof setTimeout> | null = null
    /** Base delay for wake retries; tests may lower this. */
    private jobWakeRetryBaseMs = 1_000
    private static readonly JOB_WAKE_RETRY_MAX_ATTEMPTS = 8
    /**
     * Single-flight + last-good caches for session enumerations. The backing
     * RPCs can queue for tens of seconds behind a busy engine (mid-turn or
     * reconnecting socket) while clients re-fetch on every session open;
     * enumerations change rarely, so serve cached values and revalidate.
     */
    private readonly slashCommandsEnumeration = new SessionEnumerationCache({
        ttlMs: 30_000,
        fetchTimeoutMs: 8_000
    })
    private readonly skillsEnumeration = new SessionEnumerationCache({
        ttlMs: 30_000,
        fetchTimeoutMs: 8_000
    })
    /**
     * Same single-flight + last-good treatment for machine/session model
     * lists. The backing RPC round-trips even when healthy (observed ~1s
     * floor, 3-13s under load) and every picker open re-fetches; a stalled
     * engine stretches them past the web server's 30s request cap. Model
     * catalogs change rarely, so serve cached values and revalidate. The
     * 8s cold cap sits well under that request cap — callers get a typed
     * error instead of an opaque gateway timeout.
     */
    private readonly modelListCache = new SessionEnumerationCache({
        ttlMs: 30_000,
        fetchTimeoutMs: 8_000
    })

    /**
     * Same single-flight + last-good treatment for machine agent-quota
     * snapshots. The backing RPC probes three providers on the runner and is
     * one of the slowest endpoints the hub serves (observed 3-6s healthy,
     * 170+ whole-second hits per 24h) while the web usage panel re-fetches it
     * on every focus/reconnect/poll. Quota snapshots move on the scale of
     * minutes, so a 45s TTL absorbs the refetch storms; stale serves are
     * marked `fresh: false`, and an explicit refresh bypasses the TTL while
     * still sharing the in-flight fetch and 8s cap. Entries are keyed by
     * machine id and machines are few, so no release hook is needed.
     */
    private readonly agentQuotasCache = new SessionEnumerationCache({
        ttlMs: 45_000,
        fetchTimeoutMs: 8_000
    })

    /** A model-list payload is only cacheable when the RPC actually
     *  succeeded — error bodies must propagate, never get pinned. */
    private static readonly modelListCacheable = (result: unknown): boolean =>
        !!result && typeof result === 'object' && (result as { success?: unknown }).success === true

    /**
     * A session was merged into another. The receipt rows moved with the
     * merge; what the receipt service watches in memory has to move too, or
     * a turn end reported under the surviving id would not be recognised.
     */
    private onSessionMergedAway(oldSessionId: string, newSessionId: string): void {
        this.releaseSessionEnumerations(oldSessionId)
        this.receiptService?.followMergedSession(oldSessionId, newSessionId)
    }

    /** Drop cached enumeration RPCs for a session leaving the active set
     *  (deleted or archived). The keys are never queried again; without this
     *  the per-session entries would accumulate for the hub's lifetime. */
    private releaseSessionEnumerations(sessionId: string): void {
        this.slashCommandsEnumeration.releaseSession(sessionId)
        this.skillsEnumeration.releaseSession(sessionId)
        this.modelListCache.releaseSession(sessionId)
    }
    /**
     * Hub owner id for accountable work-graph principals (A2A P1/P3).
     * Defaults to "1" for unit tests; startHub overwrites with getOrCreateOwnerId().
     */
    private hubOwnerUserId: string = '1'
    /** Test-only settings root so session-ready reconcile can run without full hub boot. */
    private settingsDataDirForTests: string | null = null
    /** Serialize settings write/fanout with first-activation / session-ready reconcile. */
    private autoBridgeConfigTail: Promise<unknown> = Promise.resolve()
    /**
     * Active Cursor sessions whose last auto-bridge Settings RPC failed.
     * Heartbeats retry persisted desired state until reconcile succeeds.
     */
    private readonly pendingAutoBridgeReconcile = new Set<string>()

    private readonly sseManager: SSEManager
    private readonly activeStreamBuffer = new ActiveStreamBuffer()

    constructor(
        private readonly store: Store,
        private readonly io: Server,
        rpcRegistry: RpcRegistry,
        sseManager: SSEManager,
    ) {
        this.sseManager = sseManager
        this.eventPublisher = new EventPublisher(sseManager, (event) => this.resolveNamespace(event))
        this.sseManager.setActiveStreamBaselineProvider?.((namespace, sessionId, all) =>
            this.getActiveStreamBaselines(namespace, sessionId, all)
        )
        this.sessionCache = new SessionCache(store, this.eventPublisher, {
            // mergeSessionData is the single choke point that deletes rows for
            // merges — resume-id rotation here and sessionCache's internal
            // dedup alike — so enumeration cleanup rides on one hook.
            onSessionMergedAway: (oldSessionId, newSessionId) => this.onSessionMergedAway(oldSessionId, newSessionId)
        })
        this.eventPublisher.subscribe((event) => {
            if (event.type === 'message-received') {
                if (isUserInputMessage(event.message.content)) {
                    this.sessionCache.refreshLastUserMessageAt(event.sessionId)
                    this.recordPromptTitle(event.sessionId, event.message.content)
                }
                if (!this.sessionCache.getSession(event.sessionId)?.hasConversationContent
                    && hasConversationMessageContent(event.message.content)) {
                    this.sessionCache.refreshConversationContent(event.sessionId)
                }
            } else if (event.type === 'message-cancelled' || event.type === 'messages-invalidated') {
                this.sessionCache.refreshConversationContent(event.sessionId)
            }
        })
        this.machineCache = new MachineCache(store, this.eventPublisher)
        this.inputTranslationService = createInputTranslationService()
        this.messageService = new MessageService(
            store,
            io,
            this.eventPublisher,
            (sessionId, updatedAt) => this.recordSessionActivity(sessionId, updatedAt),
            this.inputTranslationService,
            async () => {
                const dataDir = this.resolveSettingsDataDir()
                if (!dataDir) return false
                const settings = await readSettingsOrThrowCached(getSettingsFile(dataDir))
                return settings.translateInputByDefault === true
            }
        )
        this.titleSuggestionService = createTitleSuggestionService(store)
        this.automaticTitleSuggestionService = new AutomaticTitleSuggestionService(
            this.sessionCache,
            this.titleSuggestionService,
            Date.now,
            {
                // Hub-side per-turn title fallback for flavors without a native
                // rename tool; reads the same autoTitlePerTurn toggle the CLI
                // steer uses, so the web switch governs both paths.
                isPerTurnTitleEnabled: () => readAutoTitlePerTurnEnabled(getConfiguration().dataDir)
            }
        )
        this.rpcGateway = new RpcGateway(io, rpcRegistry)
        this.sessionCache.closeTurnsLeftOpen()
        this.reloadAll()
        // Hub start: prompts a task cancelled without a CLI's confirmation are
        // still marked in the run history; keep asking about them.
        this.cancelFollowUpList = this.loadCancelFollowUps()
        // Through the write gate: a lock error in a tick is let go of there, instead of ending the hub (store/writeGate.ts).
        this.inactivityTimer = setInterval(() => this.store.writeGate.guard('expireInactive', () => this.expireInactive()), 5_000)
        // Hub start: undelivered opt-in wakes survive process restart as eligible
        // SQLite rows — requeue after caches are warm.
        this.requeuePendingJobTerminalWakes()
        // Receipts a previous hub process was still holding: load them, and
        // settle those whose worker finished in the meantime.
        this.sessionReceipts.sweep()
        // And bots whose creation that process did not live to finish.
        this.botService.sweep()
        // Hub start: sessions a previous process was restarting when it went — see `resumeInterruptedRestarts` (it
        // never throws: a stale mark must not keep the hub from starting).
        void this.resumeInterruptedRestarts()
    }

    setHubOwnerUserId(ownerUserId: string | number): void {
        this.hubOwnerUserId = String(ownerUserId)
    }

    stop(): void {
        this.stopped = true
        this.automaticTitleSuggestionService.stop()
        this.titleTurnCompletedIds.clear()
        if (this.inactivityTimer) {
            clearInterval(this.inactivityTimer)
            this.inactivityTimer = null
        }
        if (this.jobWakeRequeueTimer) {
            clearTimeout(this.jobWakeRequeueTimer)
            this.jobWakeRequeueTimer = null
        }
        for (const timer of this.jobTerminalWakeRetryTimers.values()) {
            clearTimeout(timer)
        }
        this.jobTerminalWakeRetryTimers.clear()
        this.jobTerminalWakeRetryAttempts.clear()
        for (const pending of this.botWakeRetries.values()) {
            if (pending.timer) clearTimeout(pending.timer)
        }
        this.botWakeRetries.clear()
        for (const timer of this.stops.pendingAbortTimers.values()) clearTimeout(timer)
        this.stops.pendingAbortTimers.clear()
        this.stops.pendingAbortArmedAt.clear()
        this.activeStreamBuffer?.clear()
        this.sseManager?.setActiveStreamBaselineProvider?.(null)
        this.receiptService?.dispose()
    }

    subscribe(listener: SyncEventListener): () => void {
        return this.eventPublisher.subscribe(listener)
    }

    private resolveNamespace(event: SyncEvent): string | undefined {
        if (event.namespace) {
            return event.namespace
        }
        if ('sessionId' in event) {
            return this.getSession(event.sessionId)?.namespace
        }
        if ('machineId' in event) {
            return this.machineCache.getMachine(event.machineId)?.namespace
        }
        return undefined
    }

    getSessions(): Session[] {
        return this.sessionCache.getSessions()
    }

    private resolveOnlineMachineForSession(
        session: Session,
        namespace: string,
        options?: { strictMachineId?: boolean }
    ): Machine | null {
        const onlineMachines = this.machineCache.getOnlineMachinesByNamespace(namespace)
        if (session.metadata?.machineId) {
            const exact = onlineMachines.find((machine) => machine.id === session.metadata?.machineId)
            if (exact) return exact
            if (options?.strictMachineId) return null
        }
        if (session.metadata?.host) {
            const hostMatch = onlineMachines.find((machine) => machine.metadata?.host === session.metadata?.host)
            if (hostMatch) return hostMatch
        }
        return null
    }

    /**
     * Inactive sessions no longer have a session-scoped CLI socket, but their
     * recorded machine may still have the long-lived runner online. In that
     * case the runner can serve the current workspace without reviving the
     * agent or taking a snapshot. Keep this gate strict: only an inactive row
     * with matching machine metadata and the new read-only capability may use
     * the fallback.
     */
    private getInactiveWorkspaceFallback(sessionId: string): { machineId: string; cwd: string } | null {
        const session = this.sessionCache.getSession(sessionId)
        const machineId = session?.metadata?.machineId
        const cwd = session?.metadata?.path
        if (!session || session.active || !machineId || !cwd) {
            return null
        }

        const machine = this.resolveOnlineMachineForSession(session, session.namespace, { strictMachineId: true })
        if (!machine?.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.WorkspaceFileAccess)) {
            return null
        }

        return { machineId: machine.id, cwd }
    }

    private async withInactiveWorkspaceFallback<T>(
        sessionId: string,
        originalError: unknown,
        action: (fallback: { machineId: string; cwd: string }) => Promise<T>
    ): Promise<T> {
        if (!(originalError instanceof RpcTargetMissingError)) {
            throw originalError
        }

        const fallback = this.getInactiveWorkspaceFallback(sessionId)
        if (!fallback) {
            throw originalError
        }

        try {
            return await action(fallback)
        } catch (fallbackError) {
            // An older runner may be online but not implement this capability
            // yet. Preserve the original session-RPC diagnostic in that case;
            // real fallback errors still propagate normally.
            if (fallbackError instanceof RpcTargetMissingError) {
                throw originalError
            }
            throw fallbackError
        }
    }

    async getCursorChatStoreStatus(sessionId: string, namespace: string): Promise<CursorChatStoreStatusResult> {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return {
                type: 'error',
                message: access.reason === 'access-denied' ? 'Session access denied' : 'Session not found',
                code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found'
            }
        }

        const metadata = access.session.metadata
        if (metadata?.flavor !== 'cursor' || !metadata.path || !metadata.cursorSessionId) {
            return {
                type: 'error',
                message: 'Cursor resume metadata is unavailable',
                code: 'resume_unavailable'
            }
        }

        const targetMachine = this.resolveOnlineMachineForSession(
            access.session,
            namespace,
            { strictMachineId: true }
        )
        if (!targetMachine) {
            return { type: 'error', message: 'No machine online', code: 'no_machine_online' }
        }

        try {
            const status = await this.rpcGateway.getCursorChatStoreStatus(
                targetMachine.id,
                metadata.path,
                metadata.cursorSessionId,
                metadata.homeDir
            )
            return { type: 'success', status }
        } catch (error) {
            return {
                type: 'error',
                message: error instanceof Error ? error.message : 'Failed to inspect Cursor chat store',
                code: 'probe_failed'
            }
        }
    }

    getSessionsByNamespace(namespace: string): Session[] {
        return this.sessionCache.getSessionsByNamespace(namespace)
    }

    searchSessionContent(
        query: string,
        namespace: string,
        limit: number = 50,
        sessionIds?: readonly string[]
    ): MessageContentSearchMatch[] {
        return this.store.messages.searchContent(query, namespace, limit, sessionIds)
    }

    searchSessionContentMatches(
        query: string,
        namespace: string,
        sessionId: string,
        limit: number = 500
    ): SessionMessageContentSearchResult {
        return this.store.messages.searchContentInSession(query, namespace, sessionId, limit)
    }

    hasPotentiallyIncompleteSessionContent(
        namespace: string,
        query: string,
        sessionIds?: readonly string[]
    ): boolean {
        return this.store.messages.hasPotentiallyIncompleteContent(namespace, query, sessionIds)
    }

    setSessionPinned(sessionId: string, pinned: boolean): void {
        this.sessionCache.setSessionPinned(sessionId, pinned)
    }

    setSessionPinMode(sessionId: string, mode: 'none' | 'project' | 'global'): void {
        this.sessionCache.setSessionPinMode(sessionId, mode)
    }

    getFutureScheduledMessageCounts(sessionIds: string[], now: number = Date.now()): Map<string, number> {
        return this.store.messages.countFutureScheduledBySessionIds(sessionIds, now)
    }

    getNextScheduledAtBySessionIds(sessionIds: string[], now: number = Date.now()): Map<string, number> {
        return this.store.messages.minFutureScheduledAtBySessionIds(sessionIds, now)
    }

    getSession(sessionId: string): Session | undefined {
        return this.sessionCache.getSession(sessionId) ?? this.sessionCache.refreshSession(sessionId) ?? undefined
    }

    getSessionByNamespace(sessionId: string, namespace: string): Session | undefined {
        const session = this.sessionCache.getSessionByNamespace(sessionId, namespace)
            ?? this.sessionCache.refreshSession(sessionId)
        if (!session || session.namespace !== namespace) {
            return undefined
        }
        return session
    }

    /**
     * Session lookup for route handlers. With `followRedirects`, a merged-away
     * id resolves to its surviving session and callers must continue with the
     * returned `sessionId`; only clients that rebind to that id opt in (CLI
     * REST always; web via FOLLOW_SESSION_REDIRECTS_HEADER).
     */
    resolveSessionAccess(
        sessionId: string,
        namespace: string,
        opts?: { followRedirects?: boolean }
    ): { ok: true; sessionId: string; session: Session } | { ok: false; reason: 'not-found' | 'access-denied' } {
        return opts?.followRedirects
            ? this.sessionCache.resolveSessionAccessFollowingRedirects(sessionId, namespace)
            : this.sessionCache.resolveSessionAccess(sessionId, namespace)
    }

    /** Follow job-owner redirects after merge/dedup (tiann/hapi#1404 cold review). */
    resolveAttachedJobSessionId(sessionId: string, namespace: string): string {
        return this.sessionCache.resolveAttachedJobSessionId(sessionId, namespace)
    }

    /** Follow dual-running same-key remaps after merge (tiann/hapi#1404). */
    resolveAttachedJobKey(
        requestedSessionId: string,
        ownerSessionId: string,
        jobKey: string,
        namespace: string
    ): string {
        return this.sessionCache.resolveAttachedJobKey(
            requestedSessionId,
            ownerSessionId,
            jobKey,
            namespace
        )
    }

    /**
     * PUT path: follow existing remaps, or allocate one when a redirected late
     * registration would overwrite a different running generation.
     */
    resolveAttachedJobKeyForUpsert(
        requestedSessionId: string,
        ownerSessionId: string,
        jobKey: string,
        namespace: string,
        incomingRunId: string | undefined
    ): string {
        return this.sessionCache.resolveAttachedJobKeyForUpsert(
            requestedSessionId,
            ownerSessionId,
            jobKey,
            namespace,
            incomingRunId
        )
    }

    getActiveSessions(): Session[] {
        return this.sessionCache.getActiveSessions()
    }

    getMachines(): Machine[] {
        return this.machineCache.getMachines()
    }

    getMachinesByNamespace(namespace: string): Machine[] {
        return this.machineCache.getMachinesByNamespace(namespace)
    }

    getMachine(machineId: string): Machine | undefined {
        return this.machineCache.getMachine(machineId)
    }

    getMachineByNamespace(machineId: string, namespace: string): Machine | undefined {
        return this.machineCache.getMachineByNamespace(machineId, namespace)
    }

    getOnlineMachines(): Machine[] {
        return this.machineCache.getOnlineMachines()
    }

    getOnlineMachinesByNamespace(namespace: string): Machine[] {
        return this.machineCache.getOnlineMachinesByNamespace(namespace)
    }

    async renameMachine(machineId: string, displayName: string): Promise<void> {
        return this.machineCache.renameMachine(machineId, displayName)
    }

    getMessagesPage(
        sessionId: string,
        options: {
            limit: number
            before?: { at: number; seq: number } | null
            after?: { at: number; seq: number } | null
            until?: { at: number; seq: number } | null
            epoch?: number | null
            minConversation?: number
            rowHashes?: MessagePageRowHashes
        }
    ): MessagesResponse {
        return this.messageService.getMessagesPage(sessionId, options)
    }

    getMessageContext(sessionId: string, messageId: string): MessageContextResponse | null {
        return this.messageService.getMessageContext(sessionId, messageId)
    }

    getMessage(sessionId: string, messageId: string): DecryptedMessage | null {
        const stored = this.store.messages.getMessageById(sessionId, messageId)
        if (!stored) {
            return null
        }
        return {
            id: stored.id,
            seq: stored.seq,
            ...(stored.contentRevision ? { contentRevision: stored.contentRevision } : {}),
            localId: stored.localId,
            content: stored.content,
            createdAt: stored.createdAt,
            invokedAt: stored.invokedAt,
            scheduledAt: stored.scheduledAt,
            ...(stored.deliveryState ? { deliveryState: stored.deliveryState } : {}),
            ...(stored.deliveryPending ? { deliveryPending: true as const } : {})
        }
    }

    getActiveStreamBaselines(
        namespace: string,
        sessionId: string | null,
        all: boolean
    ): StreamBaselineEvent[] {
        if (!this.activeStreamBuffer) {
            return []
        }
        if (sessionId) {
            const session = this.getSession(sessionId)
            if (!session || session.namespace !== namespace) {
                return []
            }
            return this.activeStreamBuffer
                .getSessionStreams(sessionId)
                .map((entry) => toStreamBaselineEvent(entry, namespace))
        }
        if (!all) {
            return []
        }
        const baselines: StreamBaselineEvent[] = []
        for (const entry of this.activeStreamBuffer.getAllStreams()) {
            const session = this.getSession(entry.sessionId)
            if (session && session.namespace === namespace) {
                baselines.push(toStreamBaselineEvent(entry, namespace))
            }
        }
        return baselines
    }

    sweepIdleActiveStreams(now = Date.now()): number {
        if (!this.activeStreamBuffer) {
            return 0
        }
        const evicted = this.activeStreamBuffer.sweepIdle(now)
        this.emitStreamEndForEntries(evicted, 'idle-timeout')
        return evicted.length
    }

    private broadcastLegacyLiveSnapshot(entry: ActiveStreamEntry): void {
        const namespace = this.getSession(entry.sessionId)?.namespace
        if (!namespace) {
            return
        }
        this.sseManager.broadcast(
            {
                type: 'message-received',
                sessionId: entry.sessionId,
                namespace,
                message: buildLegacyLiveSnapshotMessage(entry)
            },
            { legacyOnly: true }
        )
    }

    private emitStreamEndForEntries(
        entries: readonly ActiveStreamEntry[],
        reason: 'idle-timeout' | 'session-ended' | 'overflow'
    ): void {
        for (const entry of entries) {
            if (entry.legacySnapshotDirty) {
                this.broadcastLegacyLiveSnapshot(entry)
            }
            this.eventPublisher.emit({
                type: 'stream-end',
                sessionId: entry.sessionId,
                streamId: entry.streamId,
                kind: entry.kind,
                reason
            })
        }
    }

    /** Inline image preview of one stored attachment (served to the web on demand). */
    getMessageAttachmentPreview(
        sessionId: string,
        messageId: string,
        attachmentId: string
    ): InlineImagePreview | null {
        return this.messageService.getMessageAttachmentPreview(sessionId, messageId, attachmentId)
    }

    getQueuedState(sessionId: string, localIds: string[]): QueuedStateResponse {
        return this.messageService.getQueuedState(sessionId, localIds)
    }

    getSessionExport(sessionId: string, session: Session, options?: { force?: boolean }): HapiSessionExportResult {
        return this.messageService.getSessionExport(sessionId, session, options)
    }

    getDeliverableMessagesAfter(sessionId: string, options: { afterSeq: number; limit: number; now: number }): DecryptedMessage[] {
        if (this.openCodeRewindPending(sessionId)) return []
        return this.messageService.getDeliverableMessagesAfter(sessionId, options)
    }

    handleRealtimeEvent(event: SyncEvent): void {
        if (event.type === 'session-updated' && event.sessionId) {
            // Closes the second half of #884: when a CLI handler emits a
            // structured patch (todos / teamState / metadata / agentState),
            // apply it in place and forward the patch as-is. This skips both
            // the DB re-read AND the full-Session SSE broadcast that the
            // legacy no-data path went through. Web clients hit
            // getSessionPatch's truthy path and patch the cache instead of
            // falling through to the per-session REST invalidation that drove
            // the refetch storm.
            //
            // `applySessionPatch` MUTATES the cached Session in place (it
            // reassigns `session.metadata = patch.metadata.value`), so we
            // MUST snapshot the metadata reference BEFORE calling it.
            // Reading `before?.metadata` after the mutation would see the
            // new value and `hasSameAgentSessionIds` would always return
            // true — breaking the dedup-on-metadata-id-change trigger that
            // the legacy `refreshSession` path got for free (refresh
            // REPLACES the cache entry, leaving the old object reference
            // intact for the caller). Use the snapshot for BOTH branches
            // so the comparison contract is identical.
            const before = this.sessionCache.getSession(event.sessionId)
            const beforeMetadata = before?.metadata ?? null
            // `applySessionPatch` mutates the cached session in place; snapshot what
            // receipts and bots watch before it runs.
            const beforeWatched = this.snapshotWatchedState(before)
            const patchApplied = event.data
                ? this.sessionCache.applySessionPatch(event.sessionId, event.data, event.namespace)
                : false

            if (patchApplied) {
                this.eventPublisher.emit(event)
                const after = this.sessionCache.getSession(event.sessionId)
                this.reconcileSteerDeliveryOwner(beforeMetadata, after)
                this.observeWatchedState(event.sessionId, beforeWatched, after)
                this.reconcilePendingClaudeRewind(after)
                if (after?.metadata && !this.hasSameAgentSessionIds(beforeMetadata, after.metadata)) {
                    if (!this.canRunCursorDedup(after)) {
                        return
                    }
                    void this.sessionCache.deduplicateByAgentSessionId(event.sessionId).catch(() => {
                        // best-effort: dedup failure is harmless, web-side safety net hides remaining duplicates
                    })
                }
                return
            }

            // No-data event (or data we can't apply directly, e.g. full
            // Session payload from a different emitter): fall back to the
            // legacy refresh-from-DB-and-broadcast path.
            this.sessionCache.refreshSession(event.sessionId)
            const after = this.sessionCache.getSession(event.sessionId)
            this.reconcileSteerDeliveryOwner(beforeMetadata, after)
            this.observeWatchedState(event.sessionId, beforeWatched, after)
            this.reconcilePendingClaudeRewind(after)
            if (after?.metadata && !this.hasSameAgentSessionIds(beforeMetadata, after.metadata)) {
                if (!this.canRunCursorDedup(after)) {
                    return
                }
                void this.sessionCache.deduplicateByAgentSessionId(event.sessionId).catch(() => {
                    // best-effort: dedup failure is harmless, web-side safety net hides remaining duplicates
                })
            }
            return
        }

        if (event.type === 'machine-updated' && event.machineId) {
            // Connect publishes machine-update-state (active=1 in SQLite) before the
            // first heartbeat. Requeue here so wake recovery is not skipped when
            // handleMachineAlive later sees wasActive already true.
            const wasActive = this.machineCache.getMachine(event.machineId)?.active === true
            const refreshed = this.machineCache.refreshMachine(event.machineId)
            const nowActive = refreshed?.active === true
            if (!wasActive && nowActive) {
                this.requeuePendingJobTerminalWakes()
                this.receiptService?.retryPending()
                this.retryBotWakes()
            }
            return
        }

        if (event.type === 'machine-agy-models-updated' && event.machineId) {
            // The runner just reported its agy catalog moved; drop the
            // cached list so the web's event-driven refetch sees it cold.
            this.modelListCache.release(event.machineId)
            this.eventPublisher.emit(event)
            return
        }

        if (event.type === 'machine-agy-models-updated' && event.machineId) {
            // The runner just reported its agy catalog moved; drop the
            // cached list so the web's event-driven refetch sees it cold.
            this.modelListCache.release(event.machineId)
            this.eventPublisher.emit(event)
            return
        }

        if (event.type === 'stream-delta' && event.sessionId) {
            const now = Date.now()
            const liveSession = this.sessionCache.getSession(event.sessionId)
            if (!liveSession?.active || now - liveSession.activeAt > MESSAGE_LIVENESS_RETOUCH_MS) {
                this.sessionCache.markSessionActive(event.sessionId)
            }
            if (!this.getSession(event.sessionId)) {
                this.sessionCache.refreshSession(event.sessionId)
            }
            const result = this.activeStreamBuffer.appendDelta({
                sessionId: event.sessionId,
                streamId: event.streamId,
                kind: event.kind,
                seq: event.seq,
                offset: event.offset,
                delta: event.delta,
                createdAt: event.createdAt,
                now
            })
            if (result.status === 'overflow') {
                if (result.entry) {
                    this.emitStreamEndForEntries([result.entry], 'overflow')
                }
                return
            }
            if (result.status !== 'appended') {
                return
            }
            this.eventPublisher.emit(event)
            if (this.activeStreamBuffer.shouldEmitLegacySnapshot(event.sessionId, event.streamId, now)) {
                this.activeStreamBuffer.markLegacySnapshotEmitted(event.sessionId, event.streamId, now)
                this.broadcastLegacyLiveSnapshot(result.entry)
            }
            return
        }

        if (event.type === 'stream-end' && event.sessionId) {
            const removed = this.activeStreamBuffer.endStream(event.sessionId, event.streamId)
            if (removed && removed.legacySnapshotDirty) {
                this.broadcastLegacyLiveSnapshot(removed)
            }
            this.eventPublisher.emit(event)
            return
        }

        if (event.type === 'message-received' && event.sessionId) {
            // Ingest traffic is itself liveness evidence. Session heartbeats
            // ride a separate channel that can stall independently (NAT state
            // timeouts, half-open sockets); a session that is still exchanging
            // messages must not be expired offline between heartbeats.
            const liveSession = this.sessionCache.getSession(event.sessionId)
            if (!liveSession?.active || Date.now() - liveSession.activeAt > MESSAGE_LIVENESS_RETOUCH_MS) {
                this.sessionCache.markSessionActive(event.sessionId)
            }
            if (!this.getSession(event.sessionId)) {
                this.sessionCache.refreshSession(event.sessionId)
            }
            this.sessionCache.syncReadState(event.sessionId)

            // A settled message supersedes any in-memory delta stream with the
            // same stream id; clean up the buffer and notify streamDelta=1 clients.
            const content = event.message?.content
            const settledTextStreamId = getTextLiveStreamId(content) === null
                ? getTextStreamId(content)
                : null
            if (settledTextStreamId !== null && this.activeStreamBuffer) {
                const cleared = this.activeStreamBuffer.endStream(event.sessionId, settledTextStreamId)
                if (cleared) {
                    this.eventPublisher.emit({
                        type: 'stream-end',
                        sessionId: event.sessionId,
                        streamId: settledTextStreamId,
                        kind: 'text',
                        reason: 'completed'
                    })
                }
            }
            const settledReasoningStreamId = getLiveReasoningStreamId(content) === null
                ? getReasoningStreamId(content)
                : null
            if (settledReasoningStreamId !== null && this.activeStreamBuffer) {
                const cleared = this.activeStreamBuffer.endStream(event.sessionId, settledReasoningStreamId)
                if (cleared) {
                    this.eventPublisher.emit({
                        type: 'stream-end',
                        sessionId: event.sessionId,
                        streamId: settledReasoningStreamId,
                        kind: 'reasoning',
                        reason: 'completed'
                    })
                }
            }
        }

        // Emit chat updates before ledger capture so SSE is not blocked on
        // synchronous SQLite ingest (cold review m5).
        this.eventPublisher.emit(event)

        if (event.type === 'message-received' && event.sessionId && 'message' in event && event.message) {
            if (extractMessageEventType(event) === 'ready') {
                this.titleTurnCompletedIds.add(event.sessionId)
                void this.automaticTitleSuggestionService.onTurnCompleted(event.sessionId)
                // The `ready` row and the reply before it are already in the transcript when
                // this event is handled (the socket handler writes before it emits).
                this.receiptService?.onTurnEndMarker(event.sessionId as string)
            } else if (this.titleTurnCompletedIds.has(event.sessionId) && !this.getSession(event.sessionId)?.thinking) {
                void this.automaticTitleSuggestionService.onTurnCompleted(event.sessionId)
            }

            // A2A P3: well-formed AGENT_NOTIFY_SUMMARY → work-graph work_ad.
            // Capture is independent of chat display settings (#1462/#1464).
            const session = this.getSession(event.sessionId)
            if (session) {
                try {
                    ingestNotifySummaryFromMessage({
                        store: this.store,
                        namespace: session.namespace,
                        sessionId: session.id,
                        messageId: event.message.id,
                        content: event.message.content,
                        ts: event.message.createdAt,
                        ownerUserId: this.hubOwnerUserId,
                        flavor: session.metadata?.flavor ?? null
                    })
                } catch (error) {
                    console.error('[work-graph] notify ingest failed', error)
                }
            }
        }
    }

    handleSessionAlive(payload: {
        sid: string
        time: number
        thinking?: boolean
        mode?: 'local' | 'remote'
        permissionMode?: PermissionMode
        model?: string | null
        modelReasoningEffort?: string | null
        effort?: string | null
        serviceTier?: string | null
        collaborationMode?: CodexCollaborationMode
    }): void {
        const before = this.sessionCache.getSession(payload.sid) ?? this.sessionCache.refreshSession(payload.sid)
        // A buffered keepalive is not a reopen. Hub-archived rows can only be
        // revived after clearSessionArchiveMetadata; self-archived CLIs keep
        // their existing reconnect path. Drop before replaying queued prompts.
        if (before?.metadata?.lifecycleState === 'archived' && before.metadata.archivedBy === 'hub') return
        const wasActive = before?.active === true
        const wasThinking = before?.thinking === true
        // A session that reports alive after its process was confirmed ended
        // is a new run: what was held for the old one is let go. One that
        // reports idle while no stop is under way is not the turn that was
        // being ended either. A keepalive from a turn still running (the
        // process the hub could not confirm ended) changes nothing: the
        // archive that process may write on its way out is still taken back.
        const stop = this.stops.stopping.get(payload.sid)
        if (stop?.processEnded === true || (!stop && payload.thinking !== true)) {
            if (stop) stop.resumed = true
            this.stops.undoCliArchiveUntil.delete(payload.sid)
        }
        this.releaseOfflineTaskHolds(payload.sid)
        const armedAbortAt = this.armedAbortAt(payload.sid)
        if (payload.thinking === false || (armedAbortAt === null && this.stops.pendingAbortArmedAt.has(payload.sid))) {
            this.disarmPendingAbort(payload.sid)
        }
        if (!wasThinking && payload.thinking === true) {
            this.automaticTitleSuggestionService.onTurnStarted(payload.sid)
        }
        // Capture the queued-prompt grace deadline before the cache consumes
        // it below; the idle reconciliation must not settle a turn while a
        // queued prompt may still be picked up into a fresh one.
        const queuedThinkingGraceDeadline = payload.thinking === false
            ? this.sessionCache.getQueuedThinkingGraceDeadline(payload.sid)
            : null
        this.sessionCache.handleSessionAlive(payload)
        // Every heartbeat is the session reporting itself; receipts may only conclude from these.
        const reported = this.sessionCache.getSession(payload.sid)
        this.receiptService?.observe(payload.sid, {
            thinking: reported?.thinking === true,
            active: reported?.active === true,
            ...(reported ? sessionWork(reported) : { blocked: false, background: false })
        })
        if (wasThinking && !this.sessionCache.getSession(payload.sid)?.thinking) {
            this.titleTurnCompletedIds.add(payload.sid)
            void this.automaticTitleSuggestionService.onTurnCompleted(payload.sid)
        } else if (this.shouldReconcileIdleTitleTurn(payload, queuedThinkingGraceDeadline)) {
            this.titleTurnCompletedIds.add(payload.sid)
            void this.automaticTitleSuggestionService.onTurnCompleted(payload.sid)
        }
        // The turn that could not be stopped is still running: stop it again
        // now, before anything queued is handed to it.
        if (payload.thinking === true && armedAbortAt !== null) {
            this.abortBeforeQueueReplay(payload.sid, armedAbortAt)
        }
        if (!this.stops.abortBeforeReplay.has(payload.sid)) this.messageService.replayImmediateQueuedMessages(payload.sid)
        this.triggerDedupIfNeeded(payload.sid)
        // First inactive → active: catch toggles while inactive (fanout is
        // active-only). Also retry sessions whose prior fanout/rollback RPC failed.
        if (!wasActive || this.pendingAutoBridgeReconcile.has(payload.sid)) {
            void this.reconcileCursorAutoBridgeSetting(payload.sid)
        }
    }

    /**
     * Idle reconciliation for wedged title turns (hermes-style): in busy
     * long-lived sessions every turn-completion signal — the ready event, the
     * thinking=true→false transition (invisible after a hub restart or a
     * missed thinking=true), and session-ended — can be suppressed, leaving
     * the persisted titleSuggestionTurn.completed=false forever with no
     * repair path. A keepalive that reports thinking=false once the
     * queued-prompt grace has expired is itself reliable idle evidence, so
     * settle the observed turn from there. Generation stays gated on the
     * store rows inside onTurnCompleted, same as the other boundaries.
     */
    private shouldReconcileIdleTitleTurn(
        payload: { sid: string; thinking?: boolean },
        queuedThinkingGraceDeadline: number | null
    ): boolean {
        if (payload.thinking !== false) return false
        const session = this.sessionCache.getSession(payload.sid)
        if (!session || session.thinking) return false
        if (session.metadata?.titleSuggestionTurn?.completed !== false) return false
        return queuedThinkingGraceDeadline === null || queuedThinkingGraceDeadline <= Date.now()
    }

    handleSessionReady(payload: { sid: string; time: number }): void {
        const session = this.sessionCache.getSession(payload.sid)
        if (session?.metadata?.dshForkPending) {
            const child = this.sessionCache.refreshSession(payload.sid)
            const expected = child?.metadata?.dshForkPending
            // Ready can arrive before the runner's spawn reply. Verify the
            // native ID, but let the fork coordinator commit the child.
            if (!child?.metadata || child.metadata.flavor !== 'dsh' || !expected || child.metadata.dshSessionId !== expected) return
        }
        if (session?.metadata?.flavor === 'opencode' && session.metadata.opencodeForkPending) {
            if (session.metadata.conversationHistoryDiverged
                || session.metadata.opencodeHistoryCheckpoint?.sessionId !== session.metadata.opencodeSessionId
                || session.metadata.opencodeHistoryCheckpoint?.localMessageIds?.length !== 0
                || session.metadata.opencodeHistoryCheckpoint?.localPublicationPending) return
            try {
                this.completeOpencodeForkValidation(payload.sid, session.namespace)
            } catch {
                return
            }
        }
        this.sessionReadyIds.add(payload.sid)
        if (session?.active && session.metadata?.codexResumePending
            && session.metadata.codexResumePending.nativeSessionId === session.metadata.codexSessionId) {
            this.writeCodexResumePending(session.id, session.namespace, undefined)
        }
        if (session?.metadata?.piResumeAttempt) {
            void this.writePiResumeAttempt(payload.sid, session.namespace, null)
                .then(() => {
                    this.piResumeQuarantinedIds.delete(payload.sid)
                    this.triggerDedupIfNeeded(payload.sid)
                })
                .catch(() => {})
        }
        // session-ready fires after set-session-config is registered (alive can
        // race earlier). Re-read under the same lock as Settings fanout.
        void this.reconcileCursorAutoBridgeSetting(payload.sid)
        this.triggerDedupIfNeeded(payload.sid)
    }

    /** @internal test hook — hub settings dataDir without createConfiguration(). */
    setSettingsDataDirForTests(dataDir: string | null): void {
        this.settingsDataDirForTests = dataDir
    }

    /**
     * Owner hub setting changed: push to every active default-namespace Cursor CLI.
     * Serialized with first-activation / session-ready reconcile.
     */
    async fanoutAutoBridgeTransientModelErrors(enabled: boolean): Promise<void> {
        await this.withAutoBridgeConfigLock(async () => {
            await this.pushAutoBridgeSettingToActiveCursorSessions(enabled)
        })
    }

    /**
     * Persist the owner auto-bridge pref and fanout under one lock so concurrent
     * Settings PUTs cannot interleave disk write / rollback / RPC push.
     */
    async applyAutoBridgeTransientModelErrorsSetting(
        dataDir: string,
        enabled: boolean
    ): Promise<void> {
        await this.withAutoBridgeConfigLock(async () => {
            const previous = await readAutoBridgeTransientModelErrorsEnabled(dataDir)
            await writeAutoBridgeTransientModelErrorsEnabled(dataDir, enabled)
            try {
                await this.pushAutoBridgeSettingToActiveCursorSessions(enabled)
            } catch (error) {
                await writeAutoBridgeTransientModelErrorsEnabled(dataDir, previous)
                await this.pushAutoBridgeSettingToActiveCursorSessions(previous).catch(() => {})
                throw error
            }
        })
    }

    private async pushAutoBridgeSettingToActiveCursorSessions(enabled: boolean): Promise<void> {
        const targets = this.sessionCache.getSessions().filter(
            (session) => session.active
                && session.namespace === 'default'
                && session.metadata?.flavor === 'cursor'
        )
        const results = await Promise.allSettled(
            targets.map((session) => this.rpcGateway.requestSessionConfig(session.id, {
                autoBridgeTransientModelErrors: enabled
            }))
        )
        results.forEach((result, index) => {
            const id = targets[index]!.id
            if (result.status === 'rejected') {
                this.pendingAutoBridgeReconcile.add(id)
            } else {
                this.pendingAutoBridgeReconcile.delete(id)
            }
        })
        if (results.some((result) => result.status === 'rejected')) {
            throw new Error('Failed to update every active Cursor session')
        }
    }

    /**
     * Push the current owner hub auto-bridge pref to one Cursor CLI.
     * Best-effort: never throws into the socket path.
     */
    async reconcileCursorAutoBridgeSetting(sessionId: string): Promise<void> {
        try {
            await this.withAutoBridgeConfigLock(async () => {
                const session = this.sessionCache.getSession(sessionId)
                    ?? this.sessionCache.refreshSession(sessionId)
                if (!session) {
                    return
                }
                if (session.namespace !== 'default' || session.metadata?.flavor !== 'cursor') {
                    return
                }
                const dataDir = this.resolveSettingsDataDir()
                if (!dataDir) {
                    return
                }
                const enabled = await readAutoBridgeTransientModelErrorsEnabled(dataDir)
                await this.rpcGateway.requestSessionConfig(sessionId, {
                    autoBridgeTransientModelErrors: enabled
                })
                this.pendingAutoBridgeReconcile.delete(sessionId)
            })
        } catch (error) {
            this.pendingAutoBridgeReconcile.add(sessionId)
            console.warn(
                `[sync] failed to reconcile auto-bridge setting for session ${sessionId}`,
                error
            )
        }
    }

    private withAutoBridgeConfigLock<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.autoBridgeConfigTail.then(fn, fn)
        this.autoBridgeConfigTail = run.then(() => undefined, () => undefined)
        return run
    }

    private resolveSettingsDataDir(): string | null {
        if (this.settingsDataDirForTests) {
            return this.settingsDataDirForTests
        }
        try {
            return getConfiguration().dataDir
        } catch {
            return null
        }
    }

    clearQueuedThinkingGrace(sessionId: string): void {
        this.sessionCache.clearQueuedThinkingGrace(sessionId)
    }

    private reconcileSteerDeliveryOwner(before: Session['metadata'], after: Session | undefined): void {
        const current = after?.metadata
        if (!before || !current || !ownsDurableDelivery(before.flavor) || current.flavor !== before.flavor) return
        // Steer admission closes before an existing request finishes draining.
        // Only replacement of the owning worker ends its confirmation lease.
        if (before.machineId !== current.machineId || before.hostPid !== current.hostPid
            || before.hostStartMarker !== current.hostStartMarker) {
            this.markSteerDispatchesUncertain(after)
        }
    }

    private markSteerDispatchesUncertain(session: Session | undefined): void {
        // These launchers own confirmation through a single worker. Shared-client
        // runtimes have separate delivery ownership and are not fenced here.
        if (!session || !ownsDurableDelivery(session.metadata?.flavor)) return
        const localIds = this.store.messages.markDispatchingMessagesIndeterminate(session.id)
        if (localIds.length > 0) {
            this.eventPublisher.emit({ type: 'messages-indeterminate', sessionId: session.id, localIds })
        }
    }

    handleSessionEnd(payload: { sid: string; time: number; reason?: SessionEndReason }): void {
        // A forced stop under way for this session is watching for this report.
        const stop = this.stops.stopping.get(payload.sid)
        if (stop) stop.reportedEnd = true
        const before = this.sessionCache.getSession(payload.sid)
        // A late report from a process this hub ended, after a process that came after it is running: the session is
        // not over, and taking this for its end would withdraw the new process's relay token and put its row away
        // (`resumeEndedSession` then reads a row that says it is not running). Which process a row names is the only
        // generation there is: the report itself carries none (2026-12-11 audit).
        const endedBefore = this.endedProcesses?.get(payload.sid)
        if (endedBefore) {
            // Only an echo of the end this hub made: soon after it, and while the row names a process other than the
            // one that was ended. One report is taken this way and no more — a real end after it is not swallowed — and
            // past the window a report is the session's own end, however recent the restart was (2026-12-11 audit: a
            // late report withdrew the new process's token and put its row away).
            const age = Date.now() - endedBefore.at
            const isEcho = age <= ENDED_PROCESS_ECHO_MS
                && before?.active === true
                && this.cameAfterEndedProcess(before, endedBefore) === true
            // The entry stays while it may still be needed: the end this hub made itself runs through here too (the
            // row is not running then), and the echo is the report that comes after the one that replaced it.
            if (isEcho || age > ENDED_PROCESS_ECHO_MS) this.endedProcesses?.delete(payload.sid)
            if (isEcho) {
                console.info(`[restart-all] session ${payload.sid}: an end report from the process that was ended arrived after the one that came; the running session is left alone`)
                return
            }
        }
        if (before?.metadata?.opencodeClearOperation?.state === 'reserved' && payload.reason !== 'cleared') {
            const operation = before.metadata.opencodeClearOperation
            if (this.transitionClearOperation(payload.sid, before.namespace, operation, 'abort-needed')) {
                this.abortOpenCodeClearSession(payload.sid, before.namespace, operation.replacementSessionId, 'abort-needed')
            }
        }
        const ownsPiAttempt = before?.metadata?.piResumeAttempt !== undefined
        const ownsPtyAttempt = before?.metadata?.ptyResumeAttempt !== undefined
        const isPiAttemptChild = this.sessionCache.getSessions().some(
            (session) => session.metadata?.piResumeAttempt?.childSessionId === payload.sid
        )
        const restorePiArchive = ownsPiAttempt && !this.sessionReadyIds.has(payload.sid)
        const restorePtyArchive = ownsPtyAttempt && !this.sessionReadyIds.has(payload.sid)
        const isCursorAcp = before?.metadata?.flavor === 'cursor'
            && before.metadata.cursorSessionProtocol === 'acp'
        const shouldRetryDedup = !ownsPiAttempt && !isPiAttemptChild && (!isCursorAcp || this.sessionReadyIds.has(payload.sid))

        this.sessionCache.handleSessionEnd(payload)
        const clearedStreams = this.activeStreamBuffer?.clearSession(payload.sid) ?? []
        this.emitStreamEndForEntries(clearedStreams, 'session-ended')
        this.markSteerDispatchesUncertain(this.sessionCache.getSession(payload.sid))
        // The process that reached other machines' gateways with the session's token is gone: the token goes
        // with it (a later start gets a new one). Not on a handoff to a local terminal: the process taking
        // over may be on the same token.
        if (payload.reason !== 'handoff') this.modelRelay?.revokeSession(payload.sid)
        this.plannedProcesses.delete(payload.sid)
        this.tokensDelivered.delete(payload.sid)
        // ACP flavors (dsh, kimi, cursor, copilot, agy) emit no claude-style
        // ready event, so a turn whose thinking transition was never observed
        // stays open forever — production traces show a quarter of short-lived
        // dsh sessions ending with titleSuggestionTurn.completed=false and no
        // title at all. Ending the session is the last reliable turn boundary,
        // so run the best-effort title fallback for every reason, not just
        // clean completions. Generation itself stays gated on the store rows
        // (answered prompt), so an aborted turn yields no title, not a wrong
        // one. (Upstream PR #2324 also seeds prompt titles from transcript
        // echoes; that half rides the next stack sync-merge with #2252.)
        this.titleTurnCompletedIds.add(payload.sid)
        void this.automaticTitleSuggestionService.onTurnCompleted(payload.sid)
        // Ending the session is the last turn boundary: settle what waits on this one.
        this.receiptService?.onSessionEnded(payload.sid)
        this.eventPublisher.emit({
            type: 'session-ended',
            sessionId: payload.sid,
            reason: payload.reason
        })
        // Retry dedup now that this session is inactive — a prior dedup may have
        // skipped it because it was still active at the time. Cursor ACP rows that
        // never reached session-ready must not dedup-merge the original on failure.
        if (shouldRetryDedup) {
            this.triggerDedupIfNeeded(payload.sid)
        }
        this.sessionReadyIds.delete(payload.sid)
        this.piResumeQuarantinedIds.delete(payload.sid)
        this.piUnexpectedTempOriginalIds.delete(payload.sid)
        if (ownsPiAttempt || isPiAttemptChild) {
            void this.clearPiAttemptForEndedSession(payload.sid, restorePiArchive)
        }
        if (ownsPtyAttempt) {
            void this.writePtyResumeAttempt(payload.sid, before!.namespace, null, restorePtyArchive).catch(() => {})
        }

        // Notify agent-terminal subscribers so the web UI shows a clear
        // termination message instead of staying connected with stale output.
        if (typeof this.io.of === 'function') {
            this.io.of('/terminal').to(`agent-session:${payload.sid}`).emit('agent-terminal:output', {
                sessionId: payload.sid,
                terminalId: 'agent',
                data: '\r\n[Session terminated]\r\n'
            })
        }
        clearAgentTerminalBuffer(payload.sid)
        // The supervisor of this session's jobs was a child of the process that just ended: a meter still saying
        // `running` will never be told otherwise (`settleStaleAttachedJobs`).
        this.settleStaleAttachedJobs(payload.sid)
    }

    /**
     * A runner reported that one of its child processes exited without the
     * CLI's normal session-end handshake (crash, SIGKILL, OOM). Accept the
     * notice only while the reported OS generation still owns the session, so
     * a late notice about a replaced process cannot flip a session that was
     * already resumed elsewhere. Accepted notices reuse the existing crash
     * path: active/thinking clear immediately, the row stays unarchived and
     * resumable, and no second lifecycle event fires for an already-ended row.
     */
    handleSessionChildExited(payload: {
        machineId: string
        namespace: string
        sid: string
        pid: number
        processStartMarker?: string
        time: number
    }): boolean {
        const session = this.sessionCache.getSessionByNamespace(payload.sid, payload.namespace)
        if (!session) return false
        if (session.metadata?.machineId !== payload.machineId) return false
        if (session.metadata?.hostPid !== payload.pid) return false
        // A marker on either side binds the notice to one process generation:
        // only an exact match proves the dying process is the registered owner.
        // When BOTH sides lack a marker (the CLI's start-marker probe can fail),
        // a pid-only match must still reject a notice older than the current
        // owner's registration — a reused pid's late notice would otherwise
        // deactivate the new owner. lifecycleStateSince is written by the CLI
        // together with hostPid on every (re)spawn of the row.
        const ownerStartMarker = session.metadata?.hostStartMarker
        if (ownerStartMarker !== undefined || payload.processStartMarker !== undefined) {
            if (ownerStartMarker !== payload.processStartMarker) return false
        } else {
            const ownerRegisteredAt = session.metadata?.lifecycleStateSince
            if (ownerRegisteredAt === undefined || payload.time < ownerRegisteredAt) return false
        }
        if (!session.active && !session.thinking) return false

        this.handleSessionEnd({ sid: session.id, time: payload.time, reason: 'error' })
        return true
    }

    handleBackgroundTasks(sessionId: string, tasks: BackgroundTask[]): void {
        this.sessionCache.setBackgroundTasks(sessionId, tasks)
    }

    updateReadState(sessionId: string, namespace: string, request: SessionReadStateRequest) {
        const result = this.store.sessions.updateReadState(sessionId, namespace, request)
        if (result?.status === 'ok') this.sessionCache.syncReadState(sessionId)
        return result
    }

    recordSessionActivity(sessionId: string, updatedAt: number): void {
        this.sessionCache.recordSessionActivity(sessionId, updatedAt)
    }

    /**
     * tiann/hapi#1820: any message on the wire is agent progress, whichever
     * side authored it. Separate from `recordSessionActivity`, which also
     * bumps `updatedAt` and is deliberately restricted to human turns so the
     * session list keeps ordering by human interaction.
     */
    recordAgentProgress(sessionId: string, at: number): void {
        this.sessionCache.recordAgentProgress(sessionId, at)
    }

    /**
     * tiann/hapi#893 (scratchlist v2). Read-side: list entries for a
     * session. Auth / namespace check is the route layer's job (via
     * `requireSessionFromParam`); by the time we get here the caller
     * already proved access.
     */
    listScratchlistEntries(sessionId: string): Array<{
        entryId: string
        text: string
        createdAt: number
        updatedAt: number
        attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
    }> {
        return this.store.scratchlist.list(sessionId).map((row) => ({
            entryId: row.entryId,
            text: row.text,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            attachments: row.attachments,
        }))
    }

    countScratchlistEntries(sessionId: string): number {
        return this.store.scratchlist.count(sessionId)
    }

    getScratchlistSessionIdsByNamespace(namespace: string): string[] {
        return this.store.scratchlist.listSessionIdsByNamespace(namespace)
    }

    sumScratchlistAttachmentBytes(sessionId: string): number {
        return this.store.scratchlist.sumAttachmentBytes(sessionId)
    }

    /**
     * Read a single entry by id. The route layer uses this to short-
     * circuit duplicate POSTs (migration retry) BEFORE running the
     * server-side cap check; otherwise an idempotent retry against a
     * session that has hit `SCRATCHLIST_MAX_ENTRIES` would 409 when it
     * should 200 with the existing row.
     */
    getScratchlistEntry(
        sessionId: string,
        entryId: string
    ): {
        entryId: string
        text: string
        createdAt: number
        updatedAt: number
        attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
    } | null {
        const row = this.store.scratchlist.get(sessionId, entryId)
        if (!row) return null
        return {
            entryId: row.entryId,
            text: row.text,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            attachments: row.attachments,
        }
    }

    /**
     * Insert a scratchlist entry. Returns the canonical row on success
     * (so the route layer can serialise it without a follow-up read).
     * Emits a `session-updated` SSE patch carrying `scratchlistUpdatedAt`
     * so other clients viewing the same session refetch.
     *
     * `outcome: 'duplicate'` covers the migration path's idempotency:
     * the web client may retry pushing a localStorage entry after a
     * partial failure; the second attempt should be a no-op rather than
     * a hard error. Route layer maps duplicate → 200/conflict per its
     * own contract; this layer just reports it.
     */
    createScratchlistEntry(
        sessionId: string,
        text: string,
        options?: {
            entryId?: string
            createdAt?: number
            attachments?: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
        }
    ): {
        outcome: 'created' | 'duplicate'
        entry: {
            entryId: string
            text: string
            createdAt: number
            updatedAt: number
            attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
        }
    } | { outcome: 'session-not-found' } {
        const result = this.store.scratchlist.create(sessionId, text, options)
        if (result.outcome === 'session-not-found') {
            return result
        }
        if (result.outcome === 'created') {
            this.sessionCache.emitScratchlistChanged(sessionId, result.entry.updatedAt)
        }
        return {
            outcome: result.outcome,
            entry: {
                entryId: result.entry.entryId,
                text: result.entry.text,
                createdAt: result.entry.createdAt,
                updatedAt: result.entry.updatedAt,
                attachments: result.entry.attachments,
            }
        }
    }

    updateScratchlistEntry(
        sessionId: string,
        entryId: string,
        patch: {
            text?: string
            attachments?: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
        }
    ): {
        entryId: string
        text: string
        createdAt: number
        updatedAt: number
        attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
    } | null {
        const updated = this.store.scratchlist.update(sessionId, entryId, patch)
        if (!updated) return null
        this.sessionCache.emitScratchlistChanged(sessionId, updated.updatedAt)
        return {
            entryId: updated.entryId,
            text: updated.text,
            createdAt: updated.createdAt,
            updatedAt: updated.updatedAt,
            attachments: updated.attachments,
        }
    }

    deleteScratchlistEntry(sessionId: string, entryId: string): boolean {
        const existing = this.store.scratchlist.get(sessionId, entryId)
        const removed = this.store.scratchlist.delete(sessionId, entryId)
        if (removed && existing) {
            // Attachment ids may be shared across entries (direct REST).
            // Only delete blobs that no remaining entry still references.
            const remainingIds = new Set(
                this.store.scratchlist
                    .list(sessionId)
                    .flatMap((entry) => entry.attachments.map((att) => att.id))
            )
            const orphaned = existing.attachments.filter((att) => !remainingIds.has(att.id))
            if (orphaned.length > 0) {
                void import('../scratchlistAttachments/storage').then(({ deleteScratchlistAttachmentFiles, getHapiHomeDir }) =>
                    deleteScratchlistAttachmentFiles(getHapiHomeDir(), orphaned)
                )
            }
            this.sessionCache.emitScratchlistChanged(sessionId, Date.now())
        }
        return removed
    }

    listSessionJobs(sessionId: string) {
        return this.store.sessionJobs.list(sessionId).map((job) => toAttachedJob(job))
    }

    getPrimaryAttachedJob(sessionId: string) {
        return this.store.sessionJobs.getPrimaryRunning(sessionId)
    }

    /**
     * The job that would actually be cut: the one whose heartbeat is inside
     * `ATTACHED_JOB_STALE_MS`. A `running` row whose supervisor is gone is not
     * one, and this is the same read `sessionCache.deleteSession` refuses on —
     * the route that answers "a job is running" has to ask the layer below's
     * question, or it refuses a delete the layer then performs
     * (2026-12-11 audit, I-8).
     */
    getPrimaryLiveAttachedJob(sessionId: string) {
        return this.store.sessionJobs.getPrimaryLiveRunning(sessionId)
    }

    getPrimaryAttachedJobsBySessionIds(sessionIds: string[]) {
        return this.store.sessionJobs.getPrimaryRunningBySessionIds(sessionIds)
    }

    /**
     * The job meters of a session whose supervisor stopped reporting: written as
     * `failed`, because the process that would have written their terminal
     * status is the one that just ended.
     *
     * `hapi job run` is spawned by the agent's shell, so it goes down with the
     * session's process (a stop, the runner's tree-kill, the machine going to
     * sleep) and its terminal PATCH is never sent. The row then says `running`
     * for the rest of the hub's run: the list shows a meter that never moves,
     * the session cannot be deleted (`sessionCache.deleteSession` refuses while a
     * job runs), and the idle sweep is held back by it
     * (2026-12-11 audit, I-1).
     *
     * Not `patchSessionJob`: that path schedules a terminal wake
     * (`maybeScheduleJobTerminalWake`), and a wake for a job that ended hours ago
     * would resume the session and post its prompt in the middle of the restart
     * that is ending it. The store writes `wake_on_terminal = 0` in the same
     * statement and leaves `run_id` alone, so a supervisor that is in fact still
     * there takes its row back with its next heartbeat and its late terminal
     * PATCH still lands (2026-12-11 audit, I-5).
     */
    private settleStaleAttachedJobs(sessionId?: string): void {
        const settled = sessionId === undefined
            ? this.store.sessionJobs.settleAllStale()
            : this.store.sessionJobs.settleStaleOfSession(sessionId)
        if (settled.length === 0) return
        for (const job of settled) {
            console.info(`[session-job] session ${job.sessionId}: job ${job.key} settled as failed — ${job.detail ?? 'no heartbeat'}`)
        }
        // One event per session: the list chrome reads the primary running job of a session, not each row.
        for (const session of new Set(settled.map((job) => job.sessionId))) {
            this.sessionCache.emitAttachedJobChanged(session, this.store.sessionJobs.getPrimaryRunning(session))
        }
    }

    /**
     * The hub-wide settle, once a minute on the inactivity tick.
     *
     * The end of a session is not the only way a supervisor goes: a hub that
     * was down while the process it supervised exited never saw the end at all,
     * and a machine that slept leaves a session that stays `active` for ever.
     * Such a row is only reachable from a sweep of the table itself (2026-12-11
     * audit, I-1).
     */
    private sweepStaleAttachedJobsFromTick(): void {
        this.staleJobSettleTick += 1
        if (this.staleJobSettleTick % STALE_JOB_SETTLE_TICKS !== 0) return
        void this.startWhenWritable('settleStaleSessionJobs', async () => {
            this.settleStaleAttachedJobs()
        })
    }

    /**
     * The meter of a job a stop's tree-kill took with it, settled against the
     * heartbeat that was read before the kill: a supervisor that is still there
     * (an orphan the kill did not reach) heartbeats, the CAS does not match, and
     * its row is left as it is (2026-12-11 audit, I-2).
     */
    private settleCutAttachedJob(sessionId: string, job: import('@hapi/protocol').AttachedJob): void {
        const settled = this.store.sessionJobs.settle(
            sessionId,
            job.key,
            job.heartbeatAt,
            Date.now(),
            'stopped with its session'
        )
        if (settled.outcome !== 'settled') return
        console.info(`[session-job] session ${sessionId}: job ${job.key} settled as failed — stopped with its session`)
        this.sessionCache.emitAttachedJobChanged(sessionId, this.store.sessionJobs.getPrimaryRunning(sessionId))
    }

    // ---- Session tasks (repeat / queue schedules) ----------------------------

    private wakeGate: SessionWakeGate | null = null
    private taskRunner: SessionTaskRunner | null = null
    /** Prompts a task cancelled without a CLI's confirmation; null until first read (see `cancelFollowUps`). */
    private cancelFollowUpList: CancelFollowUp[] | null = null

    /** A session as the wake gate and the task scheduler see it: an archived one is never resumed. */
    private wakeableSession(sessionId: string): WakeableSession | null {
        const session = this.sessionCache.getSession(sessionId)
        if (!session) return null
        return {
            id: session.id,
            namespace: session.namespace,
            active: session.active,
            archived: session.metadata?.lifecycleState === 'archived'
        }
    }

    /** Mature scheduled messages a toast was sent for (see `reportUnresumableScheduledMessages`). */
    private readonly reportedScheduledMessages = new Set<string>()

    /** Lazily built: `resumeSession` and `sessionCache` are only wired after construction. */
    private get deliveryWakeGate(): SessionWakeGate {
        this.wakeGate ??= new SessionWakeGate({
            getSession: (sessionId) => this.wakeableSession(sessionId),
            resumeSession: (sessionId, namespace) => this.resumeSession(sessionId, namespace),
            // The hub's processes are one budget, not one per caller: a run of session restarts is ending and opening
            // processes on the same runners this gate resumes on, so what it has in flight counts here. Without this the
            // two limits added up (2 restarts on a machine + 3 wakes + a job wake) and a runner was asked for far more
            // spawns than the 29-second budget per session is sized for — the overload behind "half a batch failing"
            // (2026-12-11 audit, R10).
            reservedResumes: () => this.restartsInFlight(),
            log: (message, detail) => console.warn(message, detail)
        })
        return this.wakeGate
    }

    /** How many restarts of runs are in flight right now (see `restartRunActive`): they spawn where a wake resumes. */
    private restartsInFlight(): number {
        let total = 0
        for (const active of this.restartRunActive?.values() ?? []) total += active
        return total
    }

    private get sessionTaskRunner(): SessionTaskRunner {
        this.taskRunner ??= new SessionTaskRunner({
            store: this.store,
            getSession: (sessionId) => this.wakeableSession(sessionId),
            wake: (sessionId) => this.deliveryWakeGate.wake(sessionId),
            sendMessage: (sessionId, payload) => this.sendMessage(sessionId, { ...payload, sentFrom: 'webapp' }),
            // A prompt the runner inserted whose task stopped counting it (deleted or paused while the insert
            // was under way). The ask is as patient as any task's cancel, and when no CLI confirms it, the
            // hub keeps asking: nobody else tracks that prompt any more.
            cancelMessage: (sessionId, localId, task) => this.takeBackUntrackedPrompt(task, sessionId, localId),
            promptHeld: (localId) => this.promptHeld(localId),
            onTasksChanged: (sessionId) => this.emitSessionTasksChanged(sessionId),
            log: (message, detail) => console.warn(message, detail)
        })
        return this.taskRunner
    }

    private emitSessionTasksChanged(sessionId: string): void {
        this.eventPublisher.emit({ type: 'session-tasks-changed', sessionId })
    }

    // ---- Bots and receipts ---------------------------------------------------

    private receiptService: SessionReceiptService | null = null
    private botServiceInstance: BotService | null = null

    /** Lazily built like the task runner; `sweep()` at hub start loads what a previous process left. */
    get sessionReceipts(): SessionReceiptService {
        this.receiptService ??= new SessionReceiptService({
            store: this.store,
            getSession: (sessionId) => {
                const session = this.sessionCache.getSession(sessionId)
                return session
                    ? {
                        id: session.id,
                        name: session.metadata?.name ?? null,
                        active: session.active === true,
                        thinking: session.thinking === true,
                        ...sessionWork(session)
                    }
                    : null
            },
            wake: async (sessionId) => (await this.deliveryWakeGate.wake(sessionId)).type === 'active',
            sendMessage: (sessionId, payload) => this.sendMessage(sessionId, { ...payload, sentFrom: 'hapi-system' }),
            // Through the getter, not the cached field: after a restart the bot service does not exist until
            // something asks for it, and a receipt checked before that would pass a paused bot as unpaused.
            isHeld: (parentSessionId) => this.botService.homeChatBot(parentSessionId)?.state === 'paused',
            log: (message, detail) => console.warn(message, detail)
        })
        return this.receiptService
    }

    get botService(): BotService {
        this.botServiceInstance ??= new BotService({
            store: this.store,
            getSession: (sessionId) => {
                const session = this.sessionCache.getSession(sessionId)
                return session
                    ? {
                        id: session.id,
                        name: session.metadata?.name ?? null,
                        active: session.active === true,
                        thinking: session.thinking === true,
                        agentState: session.agentState
                    }
                    : null
            },
            getMachine: (machineId) => {
                const machine = this.machineCache.getMachine(machineId)
                return machine ? { id: machine.id, namespace: machine.namespace } : null
            },
            isMachineOnline: (machineId) => this.machineCache.getMachine(machineId)?.active === true,
            receiptChildrenOf: (parentSessionId) => this.sessionReceipts.watchedChildrenOf(parentSessionId),
            sessionInNamespace: (sessionId, namespace) => this.resolveSessionAccess(sessionId, namespace, { followRedirects: true }).ok,
            prepareHome: (machineId, request) => this.rpcGateway.prepareBotHome(machineId, request),
            spawnHomeChat: (input) => this.spawnBotHomeChat(input),
            deliver: (sessionId, text, localId) => this.deliverBotMessage(sessionId, text, localId),
            queueMessage: async (sessionId, text, localId) => {
                if (!this.hasLocalMessage(sessionId, localId)) {
                    await this.sendMessage(sessionId, { text, localId, sentFrom: 'hapi-system' })
                }
            },
            hasMessage: (sessionId, localId) => this.hasLocalMessage(sessionId, localId),
            permissionModesFor: (agent) => getPermissionModesForFlavor(agent as AgentFlavor),
            listTasks: (sessionId) => this.store.sessionTasks.list(sessionId)
                .map((task) => ({
                    id: task.id,
                    state: task.state,
                    nextRunAt: task.nextRunAt,
                    pendingLocalId: task.pendingLocalId,
                    fingerprint: taskFingerprint(task)
                })),
            setTasksPaused: async (sessionId, taskIds, paused) => {
                // The same path as the owner pausing a task from the bar, taking a waiting prompt back included.
                // One the hub could not change is reported and left as it is; the others are paused all the same.
                await Promise.all(taskIds.map(async (taskId) => {
                    try {
                        const result = await this.updateSessionTask(sessionId, taskId, { paused })
                        if (result.type !== 'updated') {
                            console.warn('[bots] a schedule of the home chat was not changed', { sessionId, taskId, paused, result: result.type })
                        }
                    } catch (error) {
                        console.warn('[bots] a schedule of the home chat could not be changed', {
                            sessionId, taskId, paused, error: error instanceof Error ? error.message : error
                        })
                    }
                }))
            },
            resumeTasksAt: (sessionId, tasks) => {
                const now = Date.now()
                const store = this.store.sessionTasks
                // As for a task resumed by hand, the session's cap on active tasks holds; what does not fit stays paused, and is said so.
                const leftPaused: string[] = []
                let active = store.countActive(sessionId)
                for (const entry of tasks) {
                    const task = store.get(sessionId, entry.id)
                    if (!task || task.state !== 'paused') continue
                    if (active >= SESSION_TASK_MAX_ACTIVE_PER_SESSION) {
                        console.warn('[bots] a schedule stays paused: the session holds its cap of active tasks', { sessionId, taskId: task.id })
                        leftPaused.push(task.id)
                        continue
                    }
                    // `updateSessionTask` would run a resumed task at once; this puts it back where it was due. One
                    // that fell due while the bot was paused keeps that time, so it runs now, once, and the task
                    // runner keeps it on its original grid.
                    let nextRunAt = entry.nextRunAt
                    // The pause took the task's waiting prompt back (or the agent took it while the bot was
                    // paused): the task is as it was before that send, and with nothing pending and nothing
                    // scheduled it needs what a resume by hand gives it — the prompt goes out again, now, or
                    // at the spacing a queue task keeps.
                    if (task.pendingLocalId === null && nextRunAt === null) nextRunAt = resumeRunAt(task, task.intervalMs, now)
                    const resumed = store.update(task.id, { state: { paused: false, nextRunAt } }, now)
                    if (!resumed) continue
                    // As after a resume by hand: a round that has run its limit, with nothing pending, is over.
                    if (endsAtOnce(resumed)) {
                        store.delete(resumed.id)
                        continue
                    }
                    active += 1
                    // As for a task resumed by hand: a prompt it already sent may be delivered again.
                    if (task.pendingLocalId !== null) this.sessionTaskRunner.forgetPrompt(task.pendingLocalId)
                }
                this.emitSessionTasksChanged(sessionId)
                this.runSessionTaskTick()
                return leftPaused
            },
            // Through the getter, like `isHeld` above: never dependent on which service was built first.
            releaseReceipts: (parentSessionId) => this.sessionReceipts.releaseHeld(parentSessionId),
            emit: (event) => this.eventPublisher.emit(event),
            log: (message, detail) => console.warn(message, detail)
        })
        return this.botServiceInstance
    }

    /** Whether a message with this localId is in the session's transcript, queued or already taken. */
    sessionHasMessage(sessionId: string, localId: string): boolean {
        return this.store.messages.lookupQueuedMessage(sessionId, localId).status !== 'absent'
    }

    private hasLocalMessage(sessionId: string, localId: string): boolean {
        return this.sessionHasMessage(sessionId, localId)
    }

    /**
     * Sessions the hub still owes a delivery to. Keyed by session. An entry
     * exists while a message of the hub's is not in the session's transcript
     * yet, or while such a message is in it and the session has not been
     * started for it.
     */
    private botWakeRetriesField: Map<string, BotDeliveryRetry> | null = null
    private get botWakeRetries(): Map<string, BotDeliveryRetry> {
        return (this.botWakeRetriesField ??= new Map())
    }

    /**
     * Bring a message to a bot's home chat: the owner's answer to its
     * question, a worker's request, its first message. The message is stored
     * first, so it is there whatever happens next, and the session is woken
     * after. Whatever cannot be done now is retried, and tried again when
     * the machine reports in: what the owner said is not dropped because of
     * the state of that moment — the machine away, the gate backing off
     * after a failed start, or a history action holding the transcript.
     *
     * Rejects only when the session does not exist. The localId makes a
     * second call about the same message send nothing twice.
     */
    private async deliverBotMessage(sessionId: string, text: string, localId: string): Promise<void> {
        if (!this.sessionCache.getSession(sessionId)) throw new Error('Session not found')
        if (!this.hasLocalMessage(sessionId, localId)) {
            try {
                await this.sendMessage(sessionId, { text, localId, sentFrom: 'hapi-system' })
            } catch (error) {
                // A rewind, fork or resume holds the transcript for a moment, or the store failed just now.
                // Either way the message is kept and tried again: it exists nowhere else.
                if (!isTranscriptHeldError(error)) console.warn('[bots] message could not be stored, will retry', sessionId, error instanceof Error ? error.message : error)
                this.oweBotDelivery(sessionId, { text, localId })
                return
            }
        }
        if (!(await this.wakeForBotMessage(sessionId))) this.oweBotDelivery(sessionId)
    }

    /**
     * Start the session if it is not running and one of the hub's messages
     * is waiting in it. True when there is nothing left to start it for, or
     * it was started; false when it could not be started now. A session with
     * nothing waiting is never started, whatever asked before.
     */
    private async wakeForBotMessage(sessionId: string): Promise<boolean> {
        if (this.sessionCache.getSession(sessionId)?.active === true || !this.hasPendingBotMessage(sessionId)) {
            this.endBotWake(sessionId)
            return true
        }
        // The gate says `active`, `refused` (it tried) or `deferred` (backoff, or the hub's resume budget is spent).
        if ((await this.deliveryWakeGate.wake(sessionId)).type === 'active') {
            this.endBotWake(sessionId)
            return true
        }
        return false
    }

    /** Whether one of the hub's own messages for this session is stored and not taken yet. */
    private hasPendingBotMessage(sessionId: string): boolean {
        return this.store.messages.getImmediateQueuedLocalMessages(sessionId)
            .some((message) => isBotHubMessageLocalId(message.localId))
    }

    /** Note that the hub still owes this session something: a message not stored yet, or a start. */
    private oweBotDelivery(sessionId: string, message?: { text: string; localId: string }): void {
        let entry = this.botWakeRetries.get(sessionId)
        if (!entry) {
            entry = { unstored: [], wakeAttempts: 0, storeFailures: 0, timer: null }
            this.botWakeRetries.set(sessionId, entry)
        }
        if (message && !entry.unstored.some((waiting) => waiting.localId === message.localId)) entry.unstored.push(message)
        this.armBotDeliveryRetry(sessionId)
    }

    /**
     * Schedule the next try, if none is pending. A start that keeps failing
     * is given up after a while (the message is stored; the machine reporting
     * in takes it from there). A message not stored yet is never given up: it
     * exists only here.
     */
    private armBotDeliveryRetry(sessionId: string): void {
        const entry = this.botWakeRetries.get(sessionId)
        if (!entry || entry.timer) return
        if (entry.unstored.length === 0) {
            entry.wakeAttempts += 1
            if (entry.wakeAttempts > BOT_DELIVERY_RETRY_MAX_ATTEMPTS) return
        }
        const delays = botDeliveryRetryDelaysOverride ?? BOT_DELIVERY_RETRY_DELAYS_MS
        const delay = delays[Math.min(Math.max(entry.wakeAttempts - 1, 0), delays.length - 1)]
        const timer = setTimeout(() => {
            entry.timer = null
            void this.retryBotDelivery(sessionId, entry).catch((error) => {
                console.warn('[bots] delivery retry failed', sessionId, error instanceof Error ? error.message : error)
            })
        }, delay)
        // A pending retry must not be what keeps a process alive.
        timer.unref?.()
        entry.timer = timer
    }

    /** One try: store what is not stored, start the session if it has to be, and ask for the next try if anything is still owed. */
    private async retryBotDelivery(sessionId: string, entry: BotDeliveryRetry): Promise<void> {
        if (!this.sessionCache.getSession(sessionId)) {
            this.botWakeRetries.delete(sessionId)
            return
        }
        if (entry.unstored.length > 0 && !this.transcriptHeld(sessionId)) {
            for (const message of [...entry.unstored]) {
                try {
                    if (!this.hasLocalMessage(sessionId, message.localId)) {
                        await this.sendMessage(sessionId, { text: message.text, localId: message.localId, sentFrom: 'hapi-system' })
                    }
                } catch (error) {
                    if (isTranscriptHeldError(error)) {
                        this.again(sessionId, entry)
                        return
                    }
                    // Not a held transcript: the store itself failed. The message stays owed; say so once in a while,
                    // not on every try.
                    entry.storeFailures += 1
                    if (entry.storeFailures === 1 || entry.storeFailures % 20 === 0) {
                        console.warn('[bots] message could not be stored, still trying', sessionId, error instanceof Error ? error.message : error)
                    }
                    break
                }
                entry.unstored = entry.unstored.filter((waiting) => waiting.localId !== message.localId)
                entry.storeFailures = 0
            }
        }
        await this.wakeForBotMessage(sessionId)
        this.again(sessionId, entry)
    }

    /** Ask for the next try if this entry still owes something and has none pending. */
    private again(sessionId: string, entry: BotDeliveryRetry): void {
        if (entry.unstored.length === 0) {
            if (this.sessionCache.getSession(sessionId)?.active === true || !this.hasPendingBotMessage(sessionId)) {
                this.endBotWake(sessionId)
                return
            }
        }
        this.armBotDeliveryRetry(sessionId)
    }

    private transcriptHeld(sessionId: string): boolean {
        return this.historyActionsInFlight.has(sessionId) || this.openCodeRewindPending(sessionId)
    }

    /**
     * No start is owed any more: drop its retries and its count. A message
     * still to be stored keeps its own.
     */
    private endBotWake(sessionId: string): void {
        const entry = this.botWakeRetries.get(sessionId)
        if (!entry) return
        entry.wakeAttempts = 0
        if (entry.unstored.length === 0) {
            if (entry.timer) clearTimeout(entry.timer)
            this.botWakeRetries.delete(sessionId)
        }
    }

    /**
     * A machine reported in: what the hub owes its sessions can be handed
     * over now instead of at the next retry. What made the last attempt fail
     * (nobody there to start the session) no longer holds, so the gate's
     * backoff for these sessions is dropped.
     */
    private retryBotWakes(): void {
        for (const [sessionId, entry] of [...this.botWakeRetries]) {
            entry.wakeAttempts = 0
            if (entry.timer) clearTimeout(entry.timer)
            entry.timer = null
            this.deliveryWakeGate.forget(sessionId)
            void this.retryBotDelivery(sessionId, entry).catch((error) => {
                console.warn('[bots] delivery retry failed', sessionId, error instanceof Error ? error.message : error)
            })
        }
    }

    /** Nothing is owed to this session any more. */
    private forgetBotWake(sessionId: string): void {
        const entry = this.botWakeRetries.get(sessionId)
        if (!entry) return
        if (entry.timer) clearTimeout(entry.timer)
        this.botWakeRetries.delete(sessionId)
    }

    /**
     * A session was deleted or archived for good. What it was waiting on,
     * and what was waiting on it, cannot be settled; a bot whose home chat
     * it was cannot run any more.
     */
    private onSessionRemoved(sessionId: string): void {
        this.forgetBotWake(sessionId)
        this.deliveryWakeGate.forget(sessionId)
        this.releaseOfflineTaskHolds(sessionId)
        this.disarmPendingAbort(sessionId)
        this.receiptService?.forgetSession(sessionId)
        this.botService.onHomeChatGone(sessionId)
    }

    private async spawnBotHomeChat(input: {
        /** The id the home chat gets; the bot is already recorded under it. */
        sessionId: string
        /** Set on the session before the machine starts it. */
        name: string
        machineId: string
        homeDir: string
        agent: string
        model: string | undefined
        permissionMode: string | undefined
        namespace: string
    }): Promise<{ sessionId: string } | { error: string }> {
        const machine = this.getMachineByNamespace(input.machineId, input.namespace) ?? this.getMachine(input.machineId)
        if (!machine) return { error: 'Machine not found' }
        if (!machine.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.AgentAvailability)) {
            return { error: 'This runner must be upgraded before creating sessions' }
        }
        const result = await this.spawnSession(
            input.machineId,
            input.homeDir,
            input.agent as AgentFlavor,
            input.model,
            undefined, // modelReasoningEffort
            undefined, // yolo
            'simple',
            undefined, // worktreeName
            undefined, // resumeSessionId
            undefined, // effort
            input.permissionMode as PermissionMode | undefined,
            undefined, // serviceTier
            undefined, // existingSessionId
            undefined, // collaborationMode
            undefined, // copilotAgentMode
            undefined, // startingMode
            input.namespace,
            undefined, // resumeSessionAt
            { reservedSessionId: input.sessionId, name: input.name }
        )
        return result.type === 'success' ? { sessionId: result.sessionId } : { error: result.message }
    }

    private snapshotWatchedState(session: Session | undefined): WatchedState {
        const requests = session?.agentState?.requests
        return {
            thinking: session?.thinking === true,
            active: session?.active === true,
            requestIds: requests && Object.keys(requests).length > 0 ? Object.keys(requests) : null
        }
    }

    /**
     * Tell receipts and bots what changed for a session: its turn ended, it
     * went away, or a request appeared that a worker cannot continue without.
     */
    private observeWatchedState(sessionId: string, before: WatchedState, after: Session | undefined): void {
        const next = this.snapshotWatchedState(after)
        this.receiptService?.observe(sessionId, {
            thinking: next.thinking,
            active: next.active,
            ...(after ? sessionWork(after) : { blocked: false, background: false })
        })
        // Compare the sets, not the counts: one request answered and another
        // raised in the same update leaves the count where it was.
        const beforeIds = before.requestIds ?? []
        if ((next.requestIds?.length ?? 0) > 0 && !sameIds(beforeIds, next.requestIds ?? [])) {
            const requests = after?.agentState?.requests
            if (!requests) return
            const known = new Set(beforeIds)
            const added = Object.entries(requests)
                .filter(([requestId]) => !known.has(requestId))
                .map(([requestId, request]) => ({ requestId, request }))
            this.botService.onRequestsChanged(sessionId, added)
        } else if (beforeIds.length > 0 && !next.requestIds) {
            // All of them are gone (answered or denied): the owner's lists change just the same.
            this.botService.onRequestsChanged(sessionId, [])
        }
    }

    /**
     * Run due tasks now instead of waiting for the next 5s tick (after create / resume / run now),
     * and ask a CLI that is there about prompts cancelled without its confirmation.
     */
    private runSessionTaskTick(): void {
        if (!this.store) return
        void this.sessionTaskRunner.tick().catch((error) => {
            console.warn('[session-task] tick failed', error instanceof Error ? error.message : error)
        })
        void this.followUpCancels().catch((error) => {
            console.warn('[session-task] cancel follow-up failed', error instanceof Error ? error.message : error)
        })
    }

    /** The prompts cancelled without a CLI's confirmation; read from the run history once per process. */
    private get cancelFollowUps(): CancelFollowUp[] {
        this.cancelFollowUpList ??= this.loadCancelFollowUps()
        return this.cancelFollowUpList
    }

    private loadCancelFollowUps(): CancelFollowUp[] {
        const list: CancelFollowUp[] = []
        for (const run of this.store.sessionTasks.listRunsCancelUnconfirmed()) {
            if (run.localId === null) continue
            list.push({
                sessionId: run.sessionId,
                promptSessionId: this.store.resolveMessageTarget(run.sessionId) ?? run.sessionId,
                localId: run.localId,
                cliSeenAt: null,
                probing: false
            })
        }
        return list
    }

    /** The hub removed a task prompt without a CLI confirming it holds no copy: say so on the run row, and ask again when a CLI is there. */
    private registerCancelFollowUp(task: StoredSessionTask, promptSessionId: string, localId: string, uncountedRun?: number): void {
        const runs = this.store.sessionTasks
        if (!runs.markRunCancelUnconfirmed(task.sessionId, localId) && uncountedRun !== undefined) {
            // No run row remembers the prompt: its send was never counted (the task stopped while the
            // insert was under way). Write one, so that the ask outlives a hub restart.
            runs.recordRun({
                sessionId: task.sessionId,
                taskId: task.id,
                taskKind: task.kind,
                runNumber: uncountedRun,
                localId,
                outcome: 'cancelled',
                scheduledFor: task.nextRunAt,
                preview: sessionTaskRunPreview(task.items[task.runCount] ?? task.items[0] ?? '')
            }, Date.now())
            runs.markRunCancelUnconfirmed(task.sessionId, localId)
        }
        if (this.cancelFollowUps.some((followUp) => followUp.sessionId === task.sessionId && followUp.localId === localId)) return
        this.cancelFollowUps.push({
            sessionId: task.sessionId,
            promptSessionId,
            localId,
            cliSeenAt: null,
            probing: false
        })
    }

    /** Whether a CLI has yet to confirm it dropped an earlier copy of this prompt. The run that would send it waits until then. */
    private promptHeld(localId: string): boolean {
        return this.cancelFollowUps.some((followUp) => followUp.localId === localId)
    }

    /**
     * One pass on the tick: forget what no session holds any more, note the
     * CLIs that are there, give up on what they have had their time for, and
     * ask the rest.
     */
    private async followUpCancels(): Promise<void> {
        const now = Date.now()
        const list = this.cancelFollowUps
        const asking: CancelFollowUp[] = []
        for (const followUp of [...list]) {
            if (followUp.probing) continue
            // The runs of a merged-away session moved to its survivor: follow them.
            followUp.sessionId = this.store.resolveMessageTarget(followUp.sessionId) ?? followUp.sessionId
            if (!this.store.sessions.getSession(followUp.sessionId)) {
                // The session is gone, and with it its runs and the process that held the prompt.
                this.dropCancelFollowUp(followUp)
                continue
            }
            if (followUp.cliSeenAt === null && this.messageService.hasCliSocket(followUp.promptSessionId)) followUp.cliSeenAt = now
            if (followUp.cliSeenAt !== null && now - followUp.cliSeenAt >= SESSION_TASK_CANCEL_FOLLOW_UP_MS) {
                this.dropCancelFollowUp(followUp)
                console.warn('[session-task] gave up asking the CLI about a cancelled prompt', {
                    sessionId: followUp.sessionId,
                    localId: followUp.localId
                })
                continue
            }
            if (followUp.cliSeenAt !== null) asking.push(followUp)
        }
        await Promise.all(asking.map(async (followUp) => {
            followUp.probing = true
            try {
                await this.probeCancelledPrompt(followUp)
            } catch (error) {
                console.warn('[session-task] could not ask the CLI again about a cancelled prompt', {
                    sessionId: followUp.promptSessionId,
                    localId: followUp.localId,
                    error: error instanceof Error ? error.message : error
                })
            } finally {
                followUp.probing = false
            }
        }))
    }

    private dropCancelFollowUp(followUp: CancelFollowUp): void {
        const index = this.cancelFollowUps.indexOf(followUp)
        if (index >= 0) this.cancelFollowUps.splice(index, 1)
    }

    /**
     * Ask the CLI about a prompt a task cancelled without its confirmation.
     * A prompt whose row is still there goes through the ordinary cancel
     * (the row goes on `removed`, is stamped on `consumed`; `not-found` leaves
     * it indeterminate, since the hub must not read it as removed). A prompt
     * whose row is gone is only asked to drop its own copy: `removed` and
     * `not-found` both end the matter there.
     */
    private async probeCancelledPrompt(followUp: CancelFollowUp): Promise<void> {
        const { sessionId, promptSessionId, localId } = followUp
        let settled: 'removed' | 'consumed' | null = null
        let takenAt = 0
        if (this.store.messages.lookupQueuedMessage(promptSessionId, localId).status !== 'absent') {
            const result = await this.cancelQueuedMessage(promptSessionId, localId, { probeTimeoutMs: SESSION_TASK_CANCEL_FOLLOW_UP_PROBE_MS })
            if (result.status === 'invoked') {
                settled = 'consumed'
                takenAt = result.message.invokedAt ?? Date.now()
            } else if (result.status === 'cancelled' && result.unconfirmed !== true && result.localId === localId) {
                // The CLI confirmed the removal (the row was indeterminate and is gone only on its answer).
                settled = 'removed'
            }
        } else {
            // The fork's probe is sent per socket and says which one answered (deliver-now binds its retry to it).
            const answer = (await this.messageService.requestCliCancelAck(promptSessionId, localId, localId, SESSION_TASK_CANCEL_FOLLOW_UP_PROBE_MS)).result
            if (answer === 'removed' || answer === 'not-found') settled = 'removed'
            else if (answer === 'consumed') {
                settled = 'consumed'
                takenAt = Date.now()
            }
        }
        if (settled === null) {
            // In flight, indeterminate, or no answer: the next tick asks again, until the CLI has had its time.
            if (followUp.cliSeenAt !== null && Date.now() - followUp.cliSeenAt >= SESSION_TASK_CANCEL_FOLLOW_UP_MS) this.dropCancelFollowUp(followUp)
            return
        }
        this.dropCancelFollowUp(followUp)
        const runs = this.store.sessionTasks
        if (settled === 'removed') runs.markRunCancelled(sessionId, localId)
        else runs.markRunTaken(sessionId, localId, takenAt)
        runs.clearRunCancelUnconfirmed(sessionId, localId)
        if (settled === 'consumed') this.reportTakenPrompt(sessionId, localId)
        this.emitSessionTasksChanged(sessionId)
        // A run may have waited for this answer (see `promptHeld`): it does not wait for the next tick.
        this.runSessionTaskTick()
    }

    /**
     * A CLI reports that the agent took a prompt whose cancel it never
     * confirmed. When a pause had taken that prompt back from a task that is
     * still there, that task would send it again: the prompt counts as sent
     * after all, and the task goes on after it. The user hears of it either
     * way, through a toast.
     */
    private reportTakenPrompt(sessionId: string, localId: string): void {
        const runs = this.store.sessionTasks
        const prompt = taskPromptOf(localId)
        const task = prompt === null ? null : runs.getById(prompt.taskId)
        const pulledBack = prompt !== null && task !== null && task.pendingLocalId === null
            && task.runCount === prompt.runNumber - 1
            && runs.recountUnsent(task.id, prompt.runNumber, Date.now())
        if (pulledBack && prompt !== null) {
            const after = runs.getById(prompt.taskId)
            // Resumed since the pause: nothing else is pending, so the task goes on one interval after this take.
            if (after !== null && after.state === 'active') {
                const now = Date.now()
                runs.update(after.id, { state: { paused: false, nextRunAt: now + after.intervalMs } }, now)
            }
        }
        const session = this.getSession(sessionId)
        if (!session) return
        void this.eventPublisher
            .sendToast(session.namespace, {
                type: 'toast',
                data: {
                    title: pulledBack ? 'Paused task prompt was taken' : 'Deleted task prompt was taken',
                    body: pulledBack
                        ? 'The prompt that was pulled back when you paused the task reached the agent after all: its process still held the copy. The task does not send it again.'
                        : 'A prompt of a task you deleted reached the agent after all: its process still held the copy when the task was deleted. Check the session.',
                    sessionId,
                    url: `/sessions/${sessionId}`
                }
            })
            .catch(() => undefined)
    }

    /**
     * Scheduled messages that came due while their session was inactive used
     * to wait for the next client to open it. Resume the session instead so
     * the message goes out at the time it was scheduled for. A machine that
     * is offline makes this a no-op until it is back (see SessionWakeGate).
     */
    private wakeSessionsWithMatureMessages(sessionIds: readonly string[]): void {
        for (const sessionId of sessionIds) {
            void this.deliveryWakeGate
                .wake(sessionId)
                .then((outcome) => this.reportUnresumableScheduledMessages(sessionId, outcome))
                .catch(() => undefined)
        }
    }

    /**
     * A scheduled message that came due on a session the hub cannot resume
     * needs the user: the hub goes on retrying with backoff for as long as
     * the message waits, and nobody would see why it never goes out. Say so
     * through a toast, once per scheduled message and hub process. A machine
     * that is offline clears by itself and an archived session is a state
     * the user chose, so neither is reported; the toast is offered again on
     * the next refused wake while no visible connection has received it.
     */
    private reportUnresumableScheduledMessages(sessionId: string, outcome: SessionWakeResult): void {
        if (outcome.type !== 'refused' || taskErrorCodeFor(outcome.failure.code) !== 'session_unavailable') return
        const session = this.getSession(sessionId)
        if (!session) return
        const name = getSessionName(session)
        for (const message of this.store.messages.getMatureScheduledMessages(Date.now())) {
            if (message.sessionId !== sessionId || this.reportedScheduledMessages.has(message.id)) continue
            this.reportedScheduledMessages.add(message.id)
            const preview = createPromptTitle(message.content)
            const what = preview ? `"${preview}"` : 'A scheduled message'
            void this.eventPublisher
                .sendToast(session.namespace, {
                    type: 'toast',
                    data: {
                        title: 'Scheduled message not sent',
                        body: `${what} is waiting in ${name}: the session could not be resumed. The hub keeps retrying.`,
                        sessionId,
                        url: `/sessions/${sessionId}`
                    }
                })
                .then((delivered) => {
                    if (delivered === 0) this.reportedScheduledMessages.delete(message.id)
                })
                .catch(() => this.reportedScheduledMessages.delete(message.id))
        }
    }

    listSessionTasks(sessionId: string): SessionTask[] {
        return this.store.sessionTasks.list(sessionId).map(toSessionTask)
    }

    /** Newest first. */
    listSessionTaskRuns(sessionId: string, limit: number): SessionTaskRun[] {
        return this.store.sessionTasks.listRuns(sessionId, limit).map(toSessionTaskRun)
    }

    /** Active tasks and their earliest next run, per session (for `activeTaskCount` / `nextTaskRunAt`). */
    getSessionTaskSummaries(sessionIds: string[]): Map<string, SessionTaskSummary> {
        return this.store.sessionTasks.summarizeActiveBySessionIds(sessionIds)
    }

    createSessionTask(sessionId: string, request: CreateSessionTaskRequest): CreateSessionTaskResult {
        const now = Date.now()
        if (this.store.sessionTasks.countActive(sessionId) >= SESSION_TASK_MAX_ACTIVE_PER_SESSION) {
            return { type: 'too-many-tasks' }
        }
        const startAt = request.startAt ?? now
        const task = this.store.sessionTasks.create({
            sessionId,
            kind: request.kind,
            items: request.kind === 'queue' ? request.items.map((item) => item.text) : [request.text],
            intervalMs: request.intervalMs,
            maxRuns: request.kind === 'repeat' ? (request.maxRuns ?? null) : null,
            startAt,
            // A first run that is already past (within the route's grace) goes out now.
            nextRunAt: Math.max(startAt, now)
        })
        this.emitSessionTasksChanged(sessionId)
        this.runSessionTaskTick()
        return { type: 'created', task: toSessionTask(task) }
    }

    /**
     * Edit a task. Which fields apply depends on its kind (see
     * `wrongTaskKindFields`). A pause stops scheduling and takes the prompt
     * that is waiting back, when the CLI confirms the cancel (the request
     * waits for that answer, up to a few seconds): the task is then as before
     * the send, and a resume sends that prompt again. A prompt the CLI could
     * not be asked about stays tracked. A resume runs a task that has nothing
     * pending now, except that a task which has not run yet keeps its
     * first-run time and a queue task keeps its spacing from when the agent
     * took its last prompt. The cap of active tasks looks at the task after
     * the change: a resume counts against it, an edit that keeps the task
     * paused or ends it at once does not.
     */
    async updateSessionTask(sessionId: string, taskId: string, patch: UpdateSessionTaskRequest): Promise<UpdateSessionTaskResult> {
        const store = this.store.sessionTasks
        const task = store.get(sessionId, taskId)
        if (!task) return { type: 'not-found' }
        const wrongKind = wrongTaskKindFields(task, patch)
        if (wrongKind.length > 0) return { type: 'wrong-task-kind', fields: wrongKind }
        if (patch.maxRuns != null && patch.maxRuns < task.runCount) return { type: 'invalid-max-runs' }
        const resuming = patch.paused === false && task.state === 'paused'
        const pausing = patch.paused === true && task.state !== 'paused'

        const now = Date.now()
        const changes: Parameters<SessionTaskStore['update']>[1] = {}
        if (patch.text !== undefined) {
            changes.items = [patch.text]
        }
        if (patch.items !== undefined) {
            // The prompts already sent stay: the list is the task's history and its future.
            changes.items = [...task.items.slice(0, task.runCount), ...patch.items.map((item) => item.text)]
        }
        if (patch.intervalMs !== undefined) changes.intervalMs = patch.intervalMs
        if (patch.maxRuns !== undefined) changes.maxRuns = patch.maxRuns
        if (patch.paused !== undefined && patch.paused !== (task.state === 'paused')) {
            changes.state = {
                paused: patch.paused,
                nextRunAt: patch.paused ? null : resumeRunAt(task, patch.intervalMs ?? task.intervalMs, now)
            }
        }
        // A new interval re-anchors a task that may run after this request (it
        // stays active, or the request resumes it), has nothing pending and has
        // already run: the next prompt goes out one interval from now. A task
        // the request pauses cannot run after it, so the pause stands; a
        // paused task keeps its pause; an edit of the interval alone never
        // resumes it.
        const activeAfter = patch.paused === undefined ? task.state === 'active' : !patch.paused
        if (
            changes.intervalMs !== undefined
            && activeAfter
            && task.pendingLocalId === null
            && task.runCount > 0
        ) {
            changes.state = { paused: false, nextRunAt: now + changes.intervalMs }
        }

        // The cap is about what the session holds after the change. A resume
        // that ends the task at once (the limit brought down to what already
        // ran, nothing pending) leaves the session as it was, so it fits.
        const maxRunsAfter = changes.maxRuns === undefined ? task.maxRuns : changes.maxRuns
        if (
            resuming
            && !endsAtOnce({ ...task, maxRuns: maxRunsAfter })
            && store.countActive(sessionId) >= SESSION_TASK_MAX_ACTIVE_PER_SESSION
        ) {
            return { type: 'too-many-tasks' }
        }

        // The pause applies at once (nothing new goes out); the prompt that is
        // waiting is taken back while the runner leaves the task alone. (A
        // task with a prompt pending is never ended by the request, and the
        // pull-back lowers the count, so it cannot end it either.)
        const pullBack = pausing && task.pendingLocalId !== null
        if (pullBack) this.sessionTaskRunner.hold(taskId)
        let updated = store.update(taskId, changes, now)
        if (!updated) return { type: 'not-found' }
        if (pullBack) {
            try {
                updated = await this.pullBackOnPause(updated)
            } finally {
                this.sessionTaskRunner.release(taskId)
            }
            // Deleted while the cancel was on its way: its own delete says what became of the prompt.
            if (!updated) return { type: 'not-found' }
        }
        if (resuming) {
            // The user asked for the prompt to be delivered again: the wake count starts over.
            this.sessionTaskRunner.forgetPrompt(task.pendingLocalId)
        }
        // maxRuns brought down to what already ran ends the task now that nothing is pending
        // (with a prompt pending, the acknowledgement ends it: SessionTaskRunner.completeSend).
        if (endsAtOnce(updated)) store.delete(updated.id)
        this.emitSessionTasksChanged(sessionId)
        if (resuming || (pullBack && updated.state === 'active')) this.runSessionTaskTick()
        return { type: 'updated', task: toSessionTask(updated) }
    }

    /**
     * Ask the CLI to drop a task's waiting prompt, and classifies the answer.
     * The probe waits `SESSION_TASK_CANCEL_PROBE_MS`: the answer is the only
     * proof that the prompt will not go out. A throw counts as unconfirmed.
     */
    private async cancelWaitingPrompt(promptSessionId: string, localId: string): Promise<WaitingPromptCancel> {
        try {
            const result = await this.cancelQueuedMessage(promptSessionId, localId, { probeTimeoutMs: SESSION_TASK_CANCEL_PROBE_MS })
            if (result.status === 'cancelled') {
                // Confirmed by the CLI itself: it answered, and this call removed the row.
                return { type: 'cancelled', confirmed: result.unconfirmed !== true && result.localId === localId }
            }
            if (result.status === 'invoked') return { type: 'invoked', invokedAt: result.message.invokedAt ?? Date.now() }
        } catch (error) {
            console.warn('[session-task] could not cancel the pending prompt', {
                sessionId: promptSessionId,
                localId,
                error: error instanceof Error ? error.message : error
            })
        }
        return { type: 'unconfirmed' }
    }

    /**
     * The runner inserted a prompt and then found its task deleted or paused
     * in the meantime, so the send was never counted: the prompt goes back.
     * The ask is as patient as any task's cancel. When no CLI confirms it,
     * the hub keeps asking on its tick, and since the send wrote no run row,
     * one is written to remember the prompt by.
     */
    private async takeBackUntrackedPrompt(task: StoredSessionTask, promptSessionId: string, localId: string): Promise<void> {
        const outcome = await this.cancelWaitingPrompt(promptSessionId, localId)
        if (outcome.type === 'cancelled' && outcome.confirmed) return
        const runNumber = taskPromptOf(localId)?.runNumber
        this.registerCancelFollowUp(task, promptSessionId, localId, runNumber)
        if (outcome.type === 'cancelled') this.emitSessionTasksChanged(task.sessionId)
    }

    /**
     * The pause of a task with a prompt waiting (the task is held for the
     * runner meanwhile). When the hub's row is gone, the task is as before
     * the send: the prompt is not counted, its run row is cancelled, the wake
     * count is forgotten, and a resumed queue sends that same prompt again.
     * With no CLI in the room nobody confirmed the cancel: a wrapper that is
     * alive may still hold the prompt in memory, so it is asked to drop it
     * when it shows up (`cancelFollowUps`), and until it has, the task does
     * not send that prompt again (`promptHeld`). A prompt the agent took
     * first stays counted (the runner settles it on its next tick). A prompt
     * the CLI could not be asked about, with its row still there, stays
     * pending as before the request: the task still owns it, so nothing is
     * followed up here. Null once the task was deleted while the cancel was
     * on its way.
     */
    private async pullBackOnPause(paused: StoredSessionTask): Promise<StoredSessionTask | null> {
        const store = this.store.sessionTasks
        const localId = paused.pendingLocalId as string
        const promptSessionId = this.store.resolveMessageTarget(paused.sessionId) ?? paused.sessionId
        const outcome = await this.cancelWaitingPrompt(promptSessionId, localId)
        const current = store.getById(paused.id)
        if (!current) {
            if (outcome.type === 'invoked') store.markRunTaken(paused.sessionId, localId, outcome.invokedAt)
            return null
        }
        if (outcome.type === 'cancelled') {
            store.markRunCancelled(paused.sessionId, localId)
            if (store.unsentPending(paused.id, localId, Date.now())) {
                this.sessionTaskRunner.forgetPrompt(localId)
                if (!outcome.confirmed) this.registerCancelFollowUp(paused, promptSessionId, localId)
                // Resumed in the meantime: with nothing pending the task runs now, as a resume of such a task does,
                // unless the prompt it would send is still waiting for a CLI to confirm it dropped the earlier copy.
                const after = store.getById(paused.id) ?? current
                if (after.state === 'active' && after.pendingLocalId === null && !this.promptHeld(localId)) {
                    const now = Date.now()
                    store.update(paused.id, { state: { paused: false, nextRunAt: resumeRunAt(after, after.intervalMs, now) } }, now)
                }
            }
        } else if (outcome.type === 'invoked') {
            store.markRunTaken(paused.sessionId, localId, outcome.invokedAt)
        }
        return store.getById(paused.id) ?? current
    }

    /** Run the task's next prompt now instead of waiting for its next run. A paused task becomes active, within the session's cap. */
    runSessionTaskNow(sessionId: string, taskId: string): RunSessionTaskNowResult {
        const store = this.store.sessionTasks
        const task = store.get(sessionId, taskId)
        if (!task) return { type: 'not-found' }
        if (task.pendingLocalId !== null) return { type: 'prompt-pending', task: toSessionTask(task) }
        if (task.state === 'paused' && store.countActive(sessionId) >= SESSION_TASK_MAX_ACTIVE_PER_SESSION) {
            return { type: 'too-many-tasks' }
        }
        const now = Date.now()
        // The state change clears the stored error as well.
        const updated = store.update(taskId, { state: { paused: false, nextRunAt: now } }, now)
        if (!updated) return { type: 'not-found' }
        this.emitSessionTasksChanged(sessionId)
        this.runSessionTaskTick()
        return { type: 'queued', task: toSessionTask(updated) }
    }

    /**
     * Delete a task. The row goes first; a prompt it sent that the agent has
     * not taken yet is cancelled so it cannot go out on its own, with the
     * patient probe; the answer says what became of it (`unconfirmed` when the
     * CLI did not confirm the cancel — the row stays indeterminate in the
     * queued-message bar, where the user retries or discards it). A cancel no
     * CLI confirmed, with or without `unconfirmed` in the answer, is followed
     * up on the hub's tick (`cancelFollowUps`).
     */
    async deleteSessionTask(sessionId: string, taskId: string): Promise<DeleteSessionTaskResult> {
        const store = this.store.sessionTasks
        const task = store.get(sessionId, taskId)
        if (!task) return { type: 'not-found' }
        if (!store.delete(taskId)) return { type: 'not-found' }
        // Nothing is left to count wakes for.
        this.sessionTaskRunner.forgetPrompt(task.pendingLocalId)
        let prompt: SessionTaskDeleteResponse['prompt'] = 'none'
        if (task.pendingLocalId !== null) {
            prompt = await this.cancelTaskPrompt(task)
        }
        this.emitSessionTasksChanged(sessionId)
        return { type: 'deleted', prompt }
    }

    /**
     * Cancel the prompt a deleted task left waiting. The prompt may sit in a
     * replacement session an unfinished OpenCode /clear redirected it to.
     */
    private async cancelTaskPrompt(task: StoredSessionTask): Promise<SessionTaskDeleteResponse['prompt']> {
        const localId = task.pendingLocalId as string
        const promptSessionId = this.store.resolveMessageTarget(task.sessionId) ?? task.sessionId
        const outcome = await this.cancelWaitingPrompt(promptSessionId, localId)
        if (outcome.type === 'cancelled') {
            this.store.sessionTasks.markRunCancelled(task.sessionId, localId)
            // With no CLI in the room the hub removed its row on its own: a wrapper that is alive may still hold the prompt.
            if (!outcome.confirmed) this.registerCancelFollowUp(task, promptSessionId, localId)
            return 'cancelled'
        }
        if (outcome.type === 'invoked') {
            this.store.sessionTasks.markRunTaken(task.sessionId, localId, outcome.invokedAt)
            return 'taken'
        }
        this.registerCancelFollowUp(task, promptSessionId, localId)
        return 'unconfirmed'
    }

    /** Move outliving jobs + redirects onto another session (pre-delete). */
    transferAttachedJobs(fromSessionId: string, toSessionId: string, namespace: string): void {
        this.sessionCache.transferAttachedJobs(fromSessionId, toSessionId, namespace)
    }

    /** Shared REST/SSE watermark allocator for attachedJob patches. */
    allocateAttachedJobVersion(sessionId: string): number {
        return this.sessionCache.allocateAttachedJobVersion(sessionId)
    }

    upsertSessionJob(
        sessionId: string,
        jobKey: string,
        body: import('@hapi/protocol').AttachedJobUpsert,
        options: import('../store/sessionJobs').SessionJobWriteOptions = {}
    ):
        | { outcome: 'upserted'; job: import('@hapi/protocol').AttachedJob }
        | { outcome: 'session-not-found' }
        /** A live meter, kept: the terminal write needed `?confirm=live` or the row's own runId. */
        | { outcome: 'live'; job: import('@hapi/protocol').AttachedJob } {
        const result = this.store.sessionJobs.upsert(sessionId, jobKey, body, undefined, options)
        if (result.outcome === 'session-not-found') {
            return result
        }
        if (result.outcome === 'live') {
            // Nothing was written and nothing woke: the row is work in progress.
            return { outcome: 'live', job: toAttachedJob(result.job) }
        }
        const primary = this.store.sessionJobs.getPrimaryRunning(sessionId)
        this.sessionCache.emitAttachedJobChanged(sessionId, primary)
        this.maybeScheduleJobTerminalWake(sessionId, jobKey)
        return {
            outcome: 'upserted',
            job: toAttachedJob(result.job)
        }
    }

    patchSessionJob(
        sessionId: string,
        jobKey: string,
        patch: import('@hapi/protocol').AttachedJobPatch,
        options: import('../store/sessionJobs').SessionJobWriteOptions = {}
    ):
        | { outcome: 'patched'; job: import('@hapi/protocol').AttachedJob }
        | { outcome: 'not-found' }
        | { outcome: 'run-mismatch' }
        /** A live meter, kept: the status write came from somebody who is not its run. */
        | { outcome: 'live'; job: import('@hapi/protocol').AttachedJob } {
        const result = this.store.sessionJobs.patch(sessionId, jobKey, patch, undefined, options)
        if (result.outcome !== 'patched') {
            // A refusal writes nothing: no `attachedJob` patch is emitted (the page
            // must keep showing the meter it has) and no terminal wake is scheduled
            // — that wake is the part that would type into the running work.
            return result.outcome === 'live'
                ? { outcome: 'live', job: toAttachedJob(result.job) }
                : result
        }
        const primary = this.store.sessionJobs.getPrimaryRunning(sessionId)
        this.sessionCache.emitAttachedJobChanged(sessionId, primary)
        this.maybeScheduleJobTerminalWake(sessionId, jobKey)
        return {
            outcome: 'patched',
            job: toAttachedJob(result.job)
        }
    }

    private jobTerminalWakeRetryKey(sessionId: string, jobKey: string): string {
        return `${sessionId}\0${jobKey}`
    }

    /**
     * Follow merge/OpenCode job-owner + key redirects before claim/release/retry
     * so a deferred wake does not abandon a transferred row.
     */
    private resolveJobWakeLocation(
        sessionId: string,
        jobKey: string,
        namespace: string
    ): { sessionId: string; jobKey: string; namespace: string } {
        const ownerId = this.resolveAttachedJobSessionId(sessionId, namespace)
        const resolvedKey = this.resolveAttachedJobKey(sessionId, ownerId, jobKey, namespace)
        return { sessionId: ownerId, jobKey: resolvedKey, namespace }
    }

    private clearJobTerminalWakeRetry(sessionId: string, jobKey: string): void {
        const key = this.jobTerminalWakeRetryKey(sessionId, jobKey)
        const timer = this.jobTerminalWakeRetryTimers.get(key)
        if (timer) {
            clearTimeout(timer)
            this.jobTerminalWakeRetryTimers.delete(key)
        }
        this.jobTerminalWakeRetryAttempts.delete(key)
    }

    /**
     * After a recoverable pre-delivery failure, drop the provisional claim and
     * retry with capped rapid backoff. Exhausted budgets leave the row eligible
     * in SQLite; {@link requeuePendingJobTerminalWakes} picks them up when a
     * runner returns (or on hub start).
     */
    private scheduleJobTerminalWakeRetry(
        sessionId: string,
        jobKey: string,
        namespace: string
    ): void {
        const key = this.jobTerminalWakeRetryKey(sessionId, jobKey)
        const attempt = (this.jobTerminalWakeRetryAttempts.get(key) ?? 0) + 1
        if (attempt > SyncEngine.JOB_WAKE_RETRY_MAX_ATTEMPTS) {
            console.warn('[session-job-wake] rapid retry budget exhausted; awaiting runner recovery', {
                sessionId,
                jobKey,
                attempt,
            })
            this.clearJobTerminalWakeRetry(sessionId, jobKey)
            return
        }
        this.jobTerminalWakeRetryAttempts.set(key, attempt)
        const existing = this.jobTerminalWakeRetryTimers.get(key)
        if (existing) clearTimeout(existing)
        const delayMs = Math.min(30_000, this.jobWakeRetryBaseMs * (2 ** (attempt - 1)))
        const timer = setTimeout(() => {
            this.jobTerminalWakeRetryTimers.delete(key)
            const loc = this.resolveJobWakeLocation(sessionId, jobKey, namespace)
            this.maybeScheduleJobTerminalWake(loc.sessionId, loc.jobKey)
        }, delayMs)
        this.jobTerminalWakeRetryTimers.set(key, timer)
    }

    /**
     * Re-claim opted-in terminal wakes that are still undelivered. Called on
     * hub start and when a machine flips offline→online. Resets rapid-retry
     * budgets so a long outage can still complete after recovery.
     */
    requeuePendingJobTerminalWakes(): void {
        if (this.jobWakeRequeueTimer) return
        this.jobWakeRequeueTimer = setTimeout(() => {
            this.jobWakeRequeueTimer = null
            this.jobTerminalWakeRetryAttempts.clear()
            // Through the write gate (store/writeGate.ts). This writes, and while another process holds the database
            // it would wait on the lock for five seconds — with the whole hub — and, failing, leave the wakes
            // unclaimed until the hub's next start or the next machine coming online. Kept by the gate, it is done
            // as soon as the database is the hub's again.
            this.store.writeGate.run({ name: 'jobTerminalWakeRequeue', size: 0, invoke: () => this.reclaimJobTerminalWakes() })
        }, 250)
    }

    /** The wakes that are still to be delivered are asked for again (`requeuePendingJobTerminalWakes`). */
    private reclaimJobTerminalWakes(): void {
        let pending: import('../store/types').StoredSessionJob[] = []
        try {
            // Hub restart leaves pending:<claimId> markers with no in-flight
            // deliverer — clear them so rows are reclaimable.
            this.store.sessionJobs.clearAbandonedProvisionalWakeClaims()
            pending = this.store.sessionJobs.listPendingTerminalWakes()
        } catch (error) {
            // Not the database being in another process's hands: that one is for the gate, to have it all done again.
            if (isLockError(error)) throw error
            console.warn('[session-job-wake] list pending failed', {
                error: error instanceof Error ? error.message : String(error),
            })
            return
        }
        for (const job of pending) {
            const session = this.sessionCache.getSession(job.sessionId)
            if (!session) continue
            const loc = this.resolveJobWakeLocation(job.sessionId, job.key, session.namespace)
            this.maybeScheduleJobTerminalWake(loc.sessionId, loc.jobKey)
        }
    }

    /**
     * After a durable job write: claim one-shot terminal wake and fire-and-forget
     * resume→send (same ordering as pingPeer). Heartbeats never reach here with
     * a new terminal claim. Claim is provisional until send persists.
     */
    private maybeScheduleJobTerminalWake(sessionId: string, jobKey: string): void {
        const session = this.sessionCache.getSession(sessionId)
        const namespace = session?.namespace
        const loc = namespace
            ? this.resolveJobWakeLocation(sessionId, jobKey, namespace)
            : { sessionId, jobKey }
        const claimed = this.store.sessionJobs.claimTerminalWake(loc.sessionId, loc.jobKey)
        if (!claimed || !isTerminalJobStatus(claimed.status)) {
            return
        }
        void this.deliverJobTerminalWake(loc.sessionId, claimed, namespace).catch((error) => {
            console.warn('[session-job-wake] deliver failed', {
                sessionId: loc.sessionId,
                jobKey: loc.jobKey,
                status: claimed.status,
                error: error instanceof Error ? error.message : String(error),
            })
        })
    }

    /**
     * Resume inactive owner (if needed), wait for active, then POST a user message.
     * Injectable seams live on sessionJobWake helpers for unit tests.
     * Pre-delivery failures release the provisional claim and schedule a retry.
     */
    private async deliverJobTerminalWake(
        sessionId: string,
        job: import('../store/types').StoredSessionJob,
        namespaceHint?: string
    ): Promise<void> {
        const claimId = job.runId ?? `norun:${job.startedAt}`
        let ownerSessionId = sessionId
        let ownerJobKey = job.key
        let namespace = namespaceHint

        const releaseAndRetry = (info: Record<string, unknown>): void => {
            const ns = namespace
                ?? this.sessionCache.getSession(ownerSessionId)?.namespace
                ?? this.sessionCache.getSession(sessionId)?.namespace
            if (ns) {
                const loc = this.resolveJobWakeLocation(ownerSessionId, ownerJobKey, ns)
                ownerSessionId = loc.sessionId
                ownerJobKey = loc.jobKey
                namespace = loc.namespace
            }
            console.warn('[session-job-wake] delivery deferred', {
                sessionId: ownerSessionId,
                jobKey: ownerJobKey,
                ...info,
            })
            this.store.sessionJobs.releaseTerminalWake(ownerSessionId, ownerJobKey, claimId)
            // Also clear a stale provisional claim left on the pre-transfer row.
            if (ownerSessionId !== sessionId || ownerJobKey !== job.key) {
                this.store.sessionJobs.releaseTerminalWake(sessionId, job.key, claimId)
            }
            if (namespace) {
                this.scheduleJobTerminalWakeRetry(ownerSessionId, ownerJobKey, namespace)
            }
        }

        try {
            const session = this.sessionCache.getSession(ownerSessionId)
            if (!session) {
                releaseAndRetry({ reason: 'session_missing' })
                return
            }
            namespace = session.namespace
            let targetId = ownerSessionId

            // A turn is running: the agent is present and can read `job list`.
            // Injecting a message here would interrupt it, so drop the wake.
            if (session.active && session.thinking) {
                this.store.sessionJobs.markTerminalWakeDelivered(ownerSessionId, ownerJobKey, claimId)
                this.clearJobTerminalWakeRetry(ownerSessionId, ownerJobKey)
                this.clearJobTerminalWakeRetry(sessionId, job.key)
                return
            }

            if (!session.active) {
                const resume = await this.resumeSession(ownerSessionId, namespace)
                if (resume.type !== 'success') {
                    releaseAndRetry({
                        reason: 'resume_failed',
                        code: resume.code,
                        message: resume.message,
                    })
                    return
                }
                targetId = resume.sessionId
                // Resume/merge may have moved the job — follow redirects before release/send.
                const loc = this.resolveJobWakeLocation(ownerSessionId, ownerJobKey, namespace)
                ownerSessionId = loc.sessionId
                ownerJobKey = loc.jobKey
                const becameActive = await waitUntilSessionActive({
                    getActive: () => this.sessionCache.getSession(targetId)?.active === true,
                    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
                    now: Date.now,
                    timeoutMs: 30_000,
                    pollMs: 250,
                })
                if (!becameActive) {
                    releaseAndRetry({ reason: 'not_active', sessionId: targetId })
                    return
                }
            }

            // Pi can be active before piSessionId lands (#1143) — wait briefly.
            const live = this.sessionCache.getSession(targetId)
            if (live?.metadata?.flavor === 'pi') {
                const piReady = await waitUntilSessionActive({
                    getActive: () => {
                        const s = this.sessionCache.getSession(targetId)
                        const id = s?.metadata?.piSessionId
                        return typeof id === 'string' && id.length > 0
                    },
                    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
                    now: Date.now,
                    timeoutMs: 30_000,
                    pollMs: 250,
                })
                if (!piReady) {
                    releaseAndRetry({ reason: 'pi_session_id_missing', sessionId: targetId })
                    return
                }
                // Re-check active after pi wait (mid-wait flips).
                if (this.sessionCache.getSession(targetId)?.active !== true) {
                    const resume = await this.resumeSession(targetId, namespace)
                    if (resume.type !== 'success') {
                        releaseAndRetry({
                            reason: 're_resume_failed',
                            sessionId: targetId,
                            code: resume.code,
                        })
                        return
                    }
                    targetId = resume.sessionId
                    const loc = this.resolveJobWakeLocation(ownerSessionId, ownerJobKey, namespace)
                    ownerSessionId = loc.sessionId
                    ownerJobKey = loc.jobKey
                }
            }

            // Fence to the claimed run — key reuse mid-resume must not describe run B.
            const liveJob = this.store.sessionJobs.get(ownerSessionId, ownerJobKey)
            const liveClaimId = liveJob
                ? (liveJob.runId ?? `norun:${liveJob.startedAt}`)
                : null
            if (
                !liveJob
                || liveClaimId !== claimId
                || !liveJob.wakeOnTerminal
                || !isTerminalJobStatus(liveJob.status)
            ) {
                console.warn('[session-job-wake] claimed run superseded; dropping wake', {
                    sessionId: ownerSessionId,
                    jobKey: ownerJobKey,
                    claimId,
                    liveClaimId,
                    liveStatus: liveJob?.status,
                    liveWake: liveJob?.wakeOnTerminal,
                })
                this.store.sessionJobs.releaseTerminalWake(ownerSessionId, ownerJobKey, claimId)
                this.clearJobTerminalWakeRetry(ownerSessionId, ownerJobKey)
                this.clearJobTerminalWakeRetry(sessionId, job.key)
                return
            }

            // Prompt text from the claimed snapshot (run A), not a newer live generation.
            const text = buildJobTerminalWakePrompt({
                key: job.key,
                label: job.label,
                status: job.status,
                ...(job.detail !== undefined ? { detail: job.detail } : {}),
                ...(job.wakePrompt !== undefined ? { wakePrompt: job.wakePrompt } : {}),
                ...(job.runId !== undefined ? { runId: job.runId } : {}),
            })
            // Run-scoped localId so a rare double-send after persist dedupes;
            // unconsumed wakes stay queued across session-end until real CLI ACK.
            await this.sendMessage(targetId, {
                text,
                sentFrom: 'hapi-system',
                localId: buildJobWakeLocalId(ownerJobKey, claimId),
            })
            this.store.sessionJobs.markTerminalWakeDelivered(ownerSessionId, ownerJobKey, claimId)
            this.clearJobTerminalWakeRetry(ownerSessionId, ownerJobKey)
            this.clearJobTerminalWakeRetry(sessionId, job.key)
        } catch (error) {
            releaseAndRetry({
                reason: 'exception',
                error: error instanceof Error ? error.message : String(error),
            })
        }
    }

    deleteSessionJob(
        sessionId: string,
        jobKey: string,
        expectedRunId?: string,
        options?: { allowLive?: boolean }
    ):
        | { outcome: 'deleted'; job: AttachedJob }
        /** A live meter: kept. Only `allowLive` — an explicit confirmation — removes one. */
        | { outcome: 'live'; job: AttachedJob }
        | { outcome: 'not-found' }
        | { outcome: 'run-mismatch' } {
        const result = this.store.sessionJobs.delete(sessionId, jobKey, expectedRunId, options)
        if (result.outcome === 'deleted') {
            const primary = this.store.sessionJobs.getPrimaryRunning(sessionId)
            this.sessionCache.emitAttachedJobChanged(sessionId, primary)
            return { outcome: 'deleted', job: toAttachedJob(result.job) }
        }
        if (result.outcome === 'live') {
            return { outcome: 'live', job: toAttachedJob(result.job) }
        }
        return result
    }

    private async withScratchlistUploadLock<T>(
        namespace: string,
        sessionId: string,
        fn: () => Promise<T>
    ): Promise<T> {
        const key = `${namespace}:${sessionId}`
        const previous = this.scratchlistUploadTails.get(key) ?? Promise.resolve()
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        const tail = previous.catch(() => undefined).then(() => gate)
        this.scratchlistUploadTails.set(key, tail)
        await previous.catch(() => undefined)
        try {
            return await fn()
        } finally {
            release()
            if (this.scratchlistUploadTails.get(key) === tail) {
                this.scratchlistUploadTails.delete(key)
            }
        }
    }

    async uploadScratchlistAttachment(
        sessionId: string,
        namespace: string,
        filename: string,
        contentBase64: string,
        mimeType: string
    ): Promise<{ success: true; attachment: import('@hapi/protocol').ScratchlistAttachmentMetadata } | { success: false; error: string; code?: string }> {
        const { loadScratchlistAttachmentLimitsFromEnv, isAllowedScratchlistMime } = await import('../config/scratchlistAttachmentLimits')
        const {
            estimateBase64Bytes,
            writeScratchlistAttachmentFile,
            getHapiHomeDir,
            sumScratchlistAttachmentBytesOnDisk,
        } = await import('../scratchlistAttachments/storage')
        const { validateScratchlistAttachmentsForWrite } = await import('../scratchlistAttachments/validate')

        const limits = loadScratchlistAttachmentLimitsFromEnv()
        const estimated = estimateBase64Bytes(contentBase64)
        if (estimated > limits.maxBytesPerFile) {
            return { success: false, error: 'File too large', code: 'scratchlist_attachment_too_large' }
        }
        if (!isAllowedScratchlistMime(mimeType, limits)) {
            return { success: false, error: 'Mime type not allowed', code: 'scratchlist_attachment_mime' }
        }

        const hapiHome = getHapiHomeDir()
        const buffer = Buffer.from(contentBase64, 'base64')
        return await this.withScratchlistUploadLock(namespace, sessionId, async () => {
            const sessionBytes = await sumScratchlistAttachmentBytesOnDisk(hapiHome, namespace, sessionId)
            const provisional = {
                id: 'pending',
                filename,
                mimeType,
                size: buffer.length,
                path: 'pending',
            }
            const validation = validateScratchlistAttachmentsForWrite([provisional], limits, sessionBytes)
            if (!validation.ok) {
                return { success: false, error: validation.error, code: validation.code }
            }

            const attachment = await writeScratchlistAttachmentFile(
                hapiHome,
                namespace,
                sessionId,
                filename,
                mimeType,
                buffer
            )
            return { success: true, attachment }
        })
    }

    async resolveScratchlistAttachmentsForSession(
        sessionId: string,
        namespace: string,
        claimed: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
    ): Promise<
        | { ok: true; attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[] }
        | { ok: false; error: string }
    > {
        const {
            resolveScratchlistAttachmentsForSession: resolveAttachments,
            getHapiHomeDir,
        } = await import('../scratchlistAttachments/storage')
        return resolveAttachments(getHapiHomeDir(), namespace, sessionId, claimed)
    }

    async sumScratchlistAttachmentBytesOnDisk(sessionId: string, namespace: string): Promise<number> {
        const {
            sumScratchlistAttachmentBytesOnDisk: sumOnDisk,
            getHapiHomeDir,
        } = await import('../scratchlistAttachments/storage')
        return sumOnDisk(getHapiHomeDir(), namespace, sessionId)
    }

    async deleteScratchlistAttachmentById(
        sessionId: string,
        namespace: string,
        attachmentId: string
    ): Promise<boolean> {
        const {
            deleteScratchlistAttachmentById: deleteById,
            getHapiHomeDir,
        } = await import('../scratchlistAttachments/storage')
        return deleteById(getHapiHomeDir(), namespace, sessionId, attachmentId)
    }

    async readScratchlistAttachment(
        hubPath: string
    ): Promise<{ buffer: Buffer; mimeType: string; filename: string } | null> {
        const { readScratchlistAttachmentFile, getHapiHomeDir } = await import('../scratchlistAttachments/storage')
        const read = await readScratchlistAttachmentFile(getHapiHomeDir(), hubPath)
        if (!read) return null
        return { buffer: read.buffer, mimeType: 'application/octet-stream', filename: 'attachment' }
    }

    handleRpcRegister(event: RpcRegisterEvent): void {
        this.agentModelConfig.handleRpcRegister(event)
        this.modelCatalog.handleRpcRegister(event)
    }

    async getAgentModelConfigStatus(): Promise<AgentModelConfigStatusResponse> {
        return await this.agentModelConfig.getStatus()
    }

    async saveAgentModelConfig(
        dataDir: string,
        input: UpdateAgentModelConfigRequest
    ): Promise<AgentModelConfigStatusResponse> {
        return await this.agentModelConfig.saveAndFanOut(() => writeAgentModelConfig(dataDir, input))
    }

    async reapplyAgentModelConfig(machineId: string): Promise<{
        machine: AgentModelConfigMachineStatus
        applyResult: ApplyAgentModelConfigResponse
    }> {
        return await this.agentModelConfig.reapplyMachine(machineId)
    }

    previewAgentModelConfig(input: UpdateAgentModelConfigRequest): Promise<PreviewAgentModelConfigResponse> {
        return this.agentModelConfig.preview(input)
    }

    inspectAgentModelConfig(machineId: string): Promise<InspectAgentModelConfigResponse> {
        return this.rpcGateway.inspectAgentModelConfig(machineId)
    }

    handleMachineAlive(payload: {
        machineId: string
        time: number
        health?: unknown
        aliveSessions?: string[]
        agentModelConfig?: MachineAgentModelConfigReport
        /** Of the files that hold the machine's setup, as its runner sees them now (a runner that can carry dsh routes sends it). */
        modelSetup?: { fingerprint?: unknown }
    }): void {
        const wasActive = this.machineCache.getMachine(payload.machineId)?.active === true
        this.machineCache.handleMachineAlive(payload)
        const machine = this.machineCache.getMachine(payload.machineId)
        const nowActive = machine?.active === true
        const setupFingerprint = typeof payload.modelSetup?.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(payload.modelSetup.fingerprint)
            ? payload.modelSetup.fingerprint
            : undefined
        this.modelCatalog.handleMachineAlive(payload.machineId, nowActive, setupFingerprint)
        if (!wasActive && nowActive) {
            // A machine is back: the sessions whose plan is from before a change of the catalog — one of them may have needed this machine's key — are given the plan of now.
            this.refreshStalePlans()
            // Runner recovery: requeue wakes whose rapid-retry budget expired.
            this.requeuePendingJobTerminalWakes()
            // And receipts that were waiting for a session on this machine, and messages the hub itself has queued for one.
            this.receiptService?.retryPending()
            this.retryBotWakes()
        }
        // Guard the runtime shape too: the socket layer sanitizes, but a rogue
        // payload must not reach the declared-alive cache as e.g. a string.
        // An explicitly empty list still flows through — it REPLACES the
        // machine's previous declaration, so ended sessions lose their vouch
        // on the very next heartbeat.
        if (Array.isArray(payload.aliveSessions)) {
            this.sessionCache.noteRunnerDeclaredSessions(payload.machineId, payload.aliveSessions)
        }
        if (machine) {
            this.agentModelConfig.handleMachineAlive(
                payload.machineId,
                machine.namespace,
                payload.agentModelConfig
            )
        }
    }

    /**
     * Manual stop-runner for supervised hosts only (banner Restart).
     * Detached `hapi runner start` has no supervisor — stop would leave the
     * host offline. Require `metadata.supervisedRestart` (HAPI_RUNNER_SUPERVISED=1).
     */
    async restartMachineRunner(machineId: string, namespace: string): Promise<
        | { type: 'success'; message: string }
        | { type: 'error'; message: string; code: 'machine_not_found' | 'machine_offline' | 'restart_unsupported' | 'restart_failed' }
    > {
        const machine = this.machineCache.getMachineByNamespace(machineId, namespace)
            ?? this.machineCache.refreshMachine(machineId)
        if (!machine || machine.namespace !== namespace) {
            return { type: 'error', message: 'Machine not found', code: 'machine_not_found' }
        }
        if (!machine.active) {
            return { type: 'error', message: 'Machine is offline', code: 'machine_offline' }
        }
        if (machine.metadata?.supervisedRestart !== true) {
            return {
                type: 'error',
                message: 'Restart requires a supervised runner (HAPI_RUNNER_SUPERVISED=1); unsupervised stop would leave the host offline',
                code: 'restart_unsupported',
            }
        }
        try {
            await this.rpcGateway.stopRunner(machineId)
            return { type: 'success', message: 'Runner stop requested; supervisor will relaunch' }
        } catch (error) {
            return {
                type: 'error',
                message: error instanceof Error ? error.message : 'Failed to restart runner',
                code: 'restart_failed',
            }
        }
    }

    /** Counts the inactivity ticks; the bot sweep runs on every twelfth (a minute). */
    private botSweepTick = 0

    /**
     * Counts the inactivity ticks; the settle of job meters whose supervisor is
     * gone runs on every twelfth (a minute), the rate the supervisor writes them.
     */
    private staleJobSettleTick = 0

    /**
     * Once a minute, on the inactivity tick: a bot whose creation was
     * interrupted by a restart is not stale at the next hub start if that
     * came less than ten minutes in; it becomes so while the hub runs.
     */
    private sweepStaleBots(): void {
        if (!this.botServiceInstance) return
        this.botSweepTick += 1
        if (this.botSweepTick % 12 === 0) this.botServiceInstance.sweep()
    }

    /**
     * On the inactivity tick: one long-idle dsh conversation that still runs
     * in a process of an earlier build is opened again on the installed one
     * (`sweepIdleDshRecycles`), so that it is of the build installed now
     * before anyone writes to it. Not waited for, and one at a time.
     */
    private sweepIdleDshRecycleFromTick(): void {
        // An engine built without its constructor (a test that seeds what the tick reaches for) has none of this,
        // and one that was stopped is not looked at any more.
        if (this.idleDshRecycleConfig === undefined || this.stopped) return
        // What restarts and recycles of sessions that are gone left behind is dropped on this tick as well, before
        // either switch is read: the sweep of idle dsh sessions used to be the only place that did it, and both
        // `HAPI_DSH_IDLE_RECYCLE=off` and the sweep standing back for a run return before it — a hub run either way kept
        // an entry for every session ever restarted, and a stale `endedProcesses` entry judges the next end of a row
        // with nothing to compare against (2026-12-11 audit, R-14).
        this.forgetRestartStateFromTick()
        // Off by the hub's environment (`HAPI_DSH_IDLE_RECYCLE=off`): the way to stop this without a build — the
        // sessions then move to the installed build as before this sweep, before the message they are given.
        if (process.env.HAPI_DSH_IDLE_RECYCLE === 'off') return
        void this.startWhenWritable('idleDshRecycles', async () => {
            await this.sweepIdleDshRecycles()
        })
    }

    private expireInactive(): void {
        // The database is asked first, without waiting. Held by another process, this tick stands back altogether: a
        // write of its own would wait on the lock for five seconds, with the whole hub; and asked, the gate knows from
        // now on (store/writeGate.ts).
        if (!this.store.writeGate.canWrite()) return
        this.sweepStaleBots()
        // The database answers again, but the heartbeats that came while it was held — or what waited for it is still
        // being let through — may be waiting in the write gate, not handled yet. To judge by what was handled last
        // would let a session that went on pinging through a long lock be declared gone: nothing is let go of as idle
        // until they have been.
        const heartbeatsUnhandled = this.store.writeGate.isHolding() || this.store.writeGate.waiting > 0
        const expired = heartbeatsUnhandled ? [] : this.sessionCache.expireInactive()
        // A session that just went away may be a worker someone waits on; the
        // expiry does not pass through handleRealtimeEvent, so say it here.
        for (const id of expired) {
            const cleared = this.activeStreamBuffer?.clearSession(id) ?? []
            this.emitStreamEndForEntries(cleared, 'session-ended')
            this.receiptService?.onExpired(id)
        }
        this.sweepIdleActiveStreams()
        // Sort by most recent first so dedup keeps the newest session when multiple
        // duplicates for the same agent thread expire in the same sweep.
        const sorted = expired
            .map((id) => this.sessionCache.getSession(id))
            .filter((s): s is NonNullable<typeof s> => s != null)
            .sort((a, b) => (b.activeAt - a.activeAt) || (b.updatedAt - a.updatedAt))
        for (const session of sorted) {
            this.markSteerDispatchesUncertain(session)
            this.triggerDedupIfNeeded(session.id)
        }
        if (!heartbeatsUnhandled) {
            this.machineCache.expireInactive?.()
            // tiann/hapi#1820: `activeAt` expiry above only catches sessions whose
            // socket went quiet. Keepalive-only zombies keep `activeAt` fresh
            // forever, so reconcile their agent-health signal separately.
            this.sessionCache.reconcileKeepaliveIdle()
        }
        // Piggybacked on the inactivity tick; not a logical part of expireInactive
        // but shares its 5s cadence (avoids a second timer).
        const held = new Set(this.historyActionsInFlight)
        for (const session of this.sessionCache.getSessions()) {
            if (this.openCodeRewindPending(session.id)) held.add(session.id)
            // An archived session is neither released into nor woken (SessionWakeGate refuses it too).
            if (session.metadata?.lifecycleState === 'archived') held.add(session.id)
        }
        const maturedSessionIds = this.messageService.releaseMatureScheduledMessages(Date.now(), held)
        this.wakeSessionsWithMatureMessages(maturedSessionIds ?? [])
        // Same cadence as the scheduled-message scan above: one hub timer drives both.
        this.runSessionTaskTick()
        void this.startWhenWritable('opencodeClears', () => this.reconcileOpenCodeClears())
        this.sweepIdleDshRecycleFromTick()
        // A job meter whose supervisor is gone says `running` for ever: nothing else
        // in the hub writes its terminal status (2026-12-11 audit, I-1).
        this.sweepStaleAttachedJobsFromTick()
        this.reconcileDerivedToolWork()
        // Telemetry maintenance (P0) rides the same 5s tick: hub-plane queue
        // flush, dirty-bucket rollup, throttled retention sweep and the L3
        // 24h auto-fallback. Internally throttled and fail-silent — telemetry
        // must never break the engine tick.
        try {
            this.store.telemetry.tick(Date.now(), { dataDir: this.resolveSettingsDataDir() })
        } catch {
            // Fail-silent by contract (research report §7.2).
        }
    }

    /**
     * Work-scoped liveness sweep, piggybacked on the 5s inactivity tick.
     *
     * `thinking` is turn-scoped: the CLI flips it false at the SDK result
     * even while autonomous rounds (background tasks, scheduled follow-ups)
     * keep streaming tool calls. For connected sessions that claim neither
     * thinking nor background tasks nor an attached job, derive "open tool
     * work" straight from the transcript tail and broadcast it as
     * `derivedToolWork`, so the session row shows work instead of a stale
     * "waiting". Sessions inside the queued-prompt thinking grace are left
     * alone — their spinner is already accounted for. When a session stops
     * being eligible while the flag is still set, clear it so the derived
     * signal never outlives the state it vouched for.
     */
    private reconcileDerivedToolWork(): void {
        const now = Date.now()
        const candidates: Session[] = []
        for (const session of this.sessionCache.getSessions()) {
            if (this.isDerivedToolWorkCandidate(session, now)) {
                candidates.push(session)
            } else if (session.derivedToolWork === true) {
                this.sessionCache.noteDerivedWork(session.id, false)
            }
        }
        if (candidates.length === 0) return
        // One batched primary-job read: a session with a running attached
        // job already renders work; the sweep must not double-report.
        const primaryJobs = this.getPrimaryAttachedJobsBySessionIds(candidates.map((session) => session.id))
        for (const session of candidates) {
            if ((primaryJobs.get(session.id) ?? null) !== null) continue
            this.sessionCache.noteDerivedWork(session.id, this.store.messages.getLiveToolWork(session.id))
        }
    }

    /** Eligibility for the derived-work sweep: connected, no thinking flag,
     *  no declared background tasks, and outside the queued-thinking grace. */
    private isDerivedToolWorkCandidate(session: Session, now: number): boolean {
        if (!session.active || session.thinking) return false
        if ((session.backgroundTaskCount ?? 0) > 0) return false
        const graceUntil = this.sessionCache.getQueuedThinkingGraceDeadline(session.id)
        if (graceUntil !== null && graceUntil > now) return false
        return true
    }

    /**
     * Starts what is not waited for. Should it fail only because the database is in another process's hands, it is
     * kept by the write gate and started again once the database is the hub's — as an event that met the lock is
     * (store/writeGate.ts) — at most five times; before, such a failure was one nobody caught, and the work was lost
     * until whatever brought it round again. Anything else it fails with is left as it was: an error nothing caught.
     *
     * What comes back is the first start, kept or not: whoever wants to know how that went can; the hub does not.
     */
    private startWhenWritable(name: string, work: () => Promise<void>, triesLeft = 5): Promise<void> {
        return work().catch((error: unknown) => {
            if (!isLockError(error) || triesLeft <= 0) throw error
            this.store.writeGate.run({ name, size: 0, invoke: () => { void this.startWhenWritable(name, work, triesLeft - 1) } })
        })
    }

    private async reconcileOpenCodeClears(): Promise<void> {
        for (let session of this.sessionCache.getSessions()) {
            const operation = session.metadata?.opencodeClearOperation
            if (session.active || !operation) continue
            if (operation.state === 'reserved') continue
            if (operation.state === 'abort-needed') {
                this.abortOpenCodeClearSession(session.id, session.namespace, operation.replacementSessionId, 'abort-needed')
                continue
            }
            if (!['cleanup-confirmed', 'finalizing', 'pending', 'failed'].includes(operation.state)) continue
            if (session.metadata?.lifecycleState !== 'archived' || session.metadata.archiveReason !== 'Cleared by /clear') {
                const result = this.store.sessions.updateSessionMetadata(session.id, {
                    ...session.metadata,
                    lifecycleState: 'archived',
                    lifecycleStateSince: Date.now(),
                    archiveReason: 'Cleared by /clear'
                }, session.metadataVersion, session.namespace, { touchUpdatedAt: false })
                if (result.result !== 'success') continue
                session = this.sessionCache.refreshSession(session.id) ?? session
            }
            await this.clearOpenCodeSession(session.id, session.namespace).catch(() => {})
        }
    }

    private reloadAll(): void {
        this.sessionCache.reloadAll()
        this.machineCache.reloadAll()
        this.reconcilePendingClaudeRewinds()
        this.queuePersistedActiveCursorAutoBridgeReconcile()
    }

    /**
     * Hub restart: in-memory pendingAutoBridgeReconcile is empty. If SQLite
     * restored a Cursor row as already active, the first heartbeat is not an
     * inactive→active transition — seed those ids so handleSessionAlive still
     * pushes persisted settings.json.
     */
    private queuePersistedActiveCursorAutoBridgeReconcile(): void {
        for (const session of this.sessionCache.getSessions()) {
            if (
                session.active
                && session.namespace === 'default'
                && session.metadata?.flavor === 'cursor'
            ) {
                this.pendingAutoBridgeReconcile.add(session.id)
            }
        }
    }

    getOrCreateSession(
        tag: string,
        metadata: unknown,
        agentState: unknown,
        namespace: string,
        model?: string,
        effort?: string,
        modelReasoningEffort?: string,
        requestedId?: string
    ): Session {
        return this.sessionCache.getOrCreateSession(
            tag,
            metadata,
            agentState,
            namespace,
            model,
            effort,
            modelReasoningEffort,
            requestedId
        )
    }

    adoptPreallocatedSession(
        id: string,
        tag: string,
        metadata: unknown,
        agentState: unknown,
        namespace: string,
        model?: string,
        effort?: string,
        modelReasoningEffort?: string
    ): Session {
        return this.sessionCache.adoptPreallocatedSession(
            id,
            tag,
            metadata,
            agentState,
            namespace,
            model,
            effort,
            modelReasoningEffort
        )
    }

    getOrCreateMachine(id: string, metadata: unknown, runnerState: unknown, namespace: string): Machine {
        return this.machineCache.getOrCreateMachine(id, metadata, runnerState, namespace)
    }

    async sendMessage(
        sessionId: string,
        payload: {
            text: string
            localId?: string | null
            attachments?: Array<{
                id: string
                filename: string
                mimeType: string
                size: number
                path: string
                previewUrl?: string
            }>
            sentFrom?: 'telegram-bot' | 'webapp' | 'hapi-system'
            scheduledAt?: number | null
            deliveryMode?: MessageDeliveryMode
        }
    ): Promise<{ cancelledBeforeArrival: true } | void> {
        // The session is in use: the token it reaches other machines' gateways with is not idle. When the hub
        // has none for it any more (it lay unused past the relay's limit), the session's process is given a new
        // plan first, or every call it makes to the hub's entry would be refused.
        if (!this.modelRelay?.touch(sessionId)) await this.renewRelayPlan(sessionId)
        // A restart of this session is ending its process and opening it again. The message waits for the process that
        // comes instead of being handed to the one going away (which acks it as invoked and then dies, so the hub never
        // replays it) — and instead of being refused outright in the half of the restart that holds the transcript for
        // the resume (2026-12-11 audit).
        const inflightRestart = this.restartInFlight?.get(sessionId)
        if (inflightRestart) await inflightRestart.catch(() => undefined)
        if (this.historyActionsInFlight.has(sessionId) || this.openCodeRewindPending(sessionId)
            || this.sessionCache.getSession(sessionId)?.metadata?.dshForkPending) {
            throw new Error('Conversation history action already in progress')
        }
        // A message the user cancelled while it was on its way is not taken in: no turn starts for it.
        if (payload.localId && this.messageService.wasCancelledBeforeArrival(sessionId, payload.localId)) return { cancelledBeforeArrival: true }
        // A repeat of a row the agent took already starts no turn either.
        const duplicateOfInvoked = Boolean(
            payload.localId
            && this.store.messages.lookupQueuedMessage(this.store.messageTargetSessionId(sessionId), payload.localId).status === 'invoked'
        )
        // A dsh session still running in a process of an earlier build is opened again on the installed build before
        // the message: that process is short of models, and the next one is not. One that stays as it was is written to as before.
        const inflightRecycle = this.inFlightDshRecycles.get(sessionId)
        if (inflightRecycle) await inflightRecycle.catch(() => false)
        const earlier = await this.earlierDshProcess(sessionId)
        if (earlier) await this.reopenEarlierDshProcess(earlier)
        if (!duplicateOfInvoked && !this.sessionCache.getSession(sessionId)?.thinking) {
            this.automaticTitleSuggestionService.onTurnStarted(sessionId)
        }
        const { actualSessionId, createdAt: activeTurnStartedAt, cancelledBeforeArrival, alreadyInvoked } = await this.messageService.sendMessage(sessionId, payload)
        if (cancelledBeforeArrival) return { cancelledBeforeArrival: true }
        if (alreadyInvoked) return
        const current = this.store.sessions.getSession(actualSessionId)
        const metadata = current?.metadata as Record<string, unknown> | null | undefined
        if (current && typeof metadata?.codexImportedAt === 'number') {
            this.store.sessions.updateSessionMetadata(actualSessionId,
                { ...metadata, codexImportedAt: null }, current.metadataVersion, current.namespace,
                { touchUpdatedAt: false })
            this.sessionCache.refreshSession(actualSessionId)
        }
        this.sessionCache.markMessageQueued(actualSessionId, Date.now(), activeTurnStartedAt)
        this.sessionCache.recordSessionActivity(actualSessionId, Date.now())
    }

    /** `automatic`: the request is the page's own and not the user's hand (see MessageService.cancelQueuedMessage). */
    async cancelQueuedMessage(
        sessionId: string,
        messageId: string,
        options?: CancelQueuedMessageOptions & { automatic?: true }
    ): Promise<CancelQueuedMessageResult> {
        return this.messageService.cancelQueuedMessage(sessionId, messageId, options)
    }

    async retryIndeterminateMessage(
        sessionId: string,
        messageId: string
    ): Promise<RetryIndeterminateMessageResult> {
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        return this.messageService.retryIndeterminateMessage(sessionId, messageId)
    }

    /**
     * Explicit "send now" for a queued row: force re-deliver it to the CLI
     * (bypassing the message-id dedup that eats the session-alive replay)
     * so it is consumed into a fresh turn. Recovery affordance for rows left
     * stranded by an abort; see MessageService.deliverQueuedMessageNow.
     */
    async deliverQueuedMessageNow(
        sessionId: string,
        messageId: string
    ): Promise<DeliverQueuedMessageNowResult> {
        return this.messageService.deliverQueuedMessageNow(sessionId, messageId)
    }

    /**
     * Ask the CLI to deliver one waiting-queue message into the active turn
     * (native steer). Supported for Claude, Pi, Codex, OpenCode, Antigravity,
     * and Cursor ACP sessions; the CLI's handler is registered per flavor. Legacy
     * stream-json Cursor sessions and other flavors are rejected by the
     * capability gate.
     */
    async steerQueuedMessage(
        sessionId: string,
        messageId: string
    ): Promise<SteerQueuedMessageResponse> {
        if (this.openCodeRewindPending(sessionId)) return { status: 'failed', error: 'OpenCode rewind requires reconciliation', localId: null }
        const session = this.getSession(sessionId)
        if (!session) {
            return { status: 'failed', error: 'Session not found', localId: null }
        }
        if (!isSteeringSupportedForSession(session.metadata)) {
            // An agy session gets its ACP marker only once its CLI has picked
            // the transport, a few seconds after spawn.
            const error = session.metadata?.flavor === 'agy'
                ? 'Antigravity is not running on agy acp (yet); Steer is not available'
                : 'Steering is only supported for Claude, Pi, Codex, OpenCode, Antigravity, and Cursor ACP sessions'
            return { status: 'failed', error, localId: null }
        }
        if (session.agentState?.controlledByUser === true && !session.metadata?.capabilities?.concurrentClients) {
            return { status: 'failed', error: 'Steering is only available for remote sessions', localId: null }
        }

        const invokedResponse = (message: DecryptedMessage): SteerQueuedMessageResponse => ({
            status: 'invoked',
            message: {
                id: message.id,
                seq: message.seq,
                localId: message.localId,
                content: message.content,
                createdAt: message.createdAt,
                invokedAt: message.invokedAt,
                scheduledAt: message.scheduledAt
            }
        })
        const lookup = this.store.messages.lookupQueuedMessage(sessionId, messageId)
        if (lookup.status === 'absent') {
            return { status: 'failed', error: 'Message not found', localId: null }
        }
        if (lookup.status === 'invoked') {
            return invokedResponse(lookup.message)
        }
        const { localId, scheduledAt } = lookup
        if (!localId) {
            return { status: 'failed', error: 'Message has no localId', localId: null }
        }
        // Reject every scheduled row — mature ones included. A matured row is
        // released by the scheduled-FIFO path moments later anyway, and the web
        // never offers Steer on scheduled rows.
        if (scheduledAt != null) {
            return { status: 'failed', error: 'Scheduled messages cannot be steered', localId }
        }

        let failure: string
        try {
            const result = await this.rpcGateway.steerQueuedMessage(sessionId, localId)
            const settled = this.store.messages.lookupQueuedMessage(sessionId, messageId)
            if (settled.status === 'invoked') return { status: 'invoked', message: settled.message }
            if (result.steered) {
                return { status: 'steered', localId }
            }
            failure = result.error ?? 'Steer failed'
        } catch (error) {
            failure = error instanceof Error ? error.message : 'Steer failed'
        }
        // The consumed event can win the race against an RPC error or stale
        // negative reply. Persisted invocation is authoritative in either case.
        const current = this.store.messages.lookupQueuedMessage(sessionId, messageId)
        if (current.status === 'invoked') return invokedResponse(current.message)
        return { status: 'failed', error: failure, localId }
    }

    async approvePermission(
        sessionId: string,
        requestId: string,
        mode?: PermissionMode,
        allowTools?: string[],
        decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort',
        answers?: Record<string, string[]> | Record<string, { answers: string[] }>
    ): Promise<void> {
        // Do not clear agentState.requests here on PermissionRequestNotFoundError.
        // A concurrent first answer may still be finalizing asynchronously; hub-side
        // cancel would race it into "canceled" and drop the real decision
        // (tiann/hapi#2415 review). CLI orphan finalize owns sticky-badge cleanup.
        await this.rpcGateway.approvePermission(sessionId, requestId, mode, allowTools, decision, answers)
    }

    async denyPermission(
        sessionId: string,
        requestId: string,
        decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
    ): Promise<void> {
        await this.rpcGateway.denyPermission(sessionId, requestId, decision)
    }

    /**
     * Ask the agent to stop the turn it is on. `timeoutMs` bounds the wait for
     * the CLI's acknowledgement.
     *
     * A prompt queued before is not going to be picked up: every flavour
     * drops its queue on an abort. So the grace that keeps a session with
     * such a prompt shown as running ends here, and the agent's next idle
     * report says that it stopped.
     */
    async abortSession(sessionId: string, timeoutMs: number = ABORT_RPC_TIMEOUT_MS): Promise<void> {
        if (this.openCodeRewindPending(sessionId)) throw new Error(OPENCODE_REWIND_PENDING_MESSAGE)
        this.sessionCache.clearQueuedThinkingGrace(sessionId)
        await this.rpcGateway.abortSession(sessionId, timeoutMs)
    }

    /**
     * Stop a session that an Abort did not stop, and say which way it went.
     *
     * The agent is asked once more and given a moment. A session still running
     * after that has its process ended by the runner (`killed`) when the
     * caller allows it (`kill`: only for a session that can be resumed) and a
     * runner started it. Otherwise the hub only marks the session stopped
     * (`detached`), keeps the stop armed for when the session reports running
     * again, and holds the tasks whose waiting prompt would wake the session.
     *
     * The session need not be online: the case this is for is one whose CLI
     * socket is gone while the hub still shows it running.
     */
    async forceStopSession(sessionId: string, options: { kill: boolean }): Promise<ForceStopResult> {
        if (this.openCodeRewindPending(sessionId)) throw new Error(OPENCODE_REWIND_PENDING_MESSAGE)
        const existing = this.stops.requests.get(sessionId)
        if (existing) return existing
        const operation = this.forceStopOnce(sessionId, options.kill === true)
        this.stops.requests.set(sessionId, operation)
        try {
            return await operation
        } finally {
            if (this.stops.requests.get(sessionId) === operation) this.stops.requests.delete(sessionId)
        }
    }

    private async forceStopOnce(sessionId: string, kill: boolean): Promise<ForceStopResult> {
        const session = this.sessionCache.getSession(sessionId) ?? this.sessionCache.refreshSession(sessionId)
        if (!session) throw new Error('Session not found')
        // A stop left armed from an earlier attempt counts as still running: the turn was never seen to end.
        if (!session.thinking && this.armedAbortAt(sessionId) === null) return { outcome: 'already-idle', pausedTasks: 0 }
        // This request takes over from it.
        this.disarmPendingAbort(sessionId)

        if (await this.abortOnceMore(sessionId)) return { outcome: 'aborted', pausedTasks: 0 }

        // Before the session goes offline: a task whose prompt is waiting would wake it again.
        let pausedTasks = await this.pauseTasksWithWaitingPrompts(sessionId)
        const state: ForceStopUnderWay = { askedAt: 0, processEnded: false, resumed: false, reportedEnd: false }
        this.stops.stopping.set(sessionId, state)
        let outcome: ForceStopOutcome = 'detached'
        // A job meter of this session that is still live: the runner is about to tree-kill the process the
        // supervisor was started under, and nothing else will ever write the row's terminal status. Read before
        // the kill and settled after it, CAS on the heartbeat read here: a supervisor that is somehow still there
        // heartbeats and the write does not land (2026-12-11 audit, I-2 — the kill path never asked).
        const cutJob = kill ? this.store.sessionJobs.getPrimaryLiveRunning(sessionId) : null
        if (cutJob !== null) {
            console.info(`[session-job] session ${sessionId}: job ${cutJob.key} is cut by the kill; its supervisor will not report the end`)
        }
        try {
            const metadata = this.sessionCache.getSession(sessionId)?.metadata
            const attempt: EndAttempt = kill && metadata
                ? await this.endSessionProcess(sessionId, session.namespace, metadata, state)
                : 'refused'
            if (kill && metadata && (attempt === 'stopped' || attempt === 'already_gone')) {
                state.processEnded = true
                await this.settleEndedProcess(sessionId, state)
                // The job the kill took with it: its meter is settled here rather than being left to the minute
                // sweep, because the row is the receipt of what this stop did (2026-12-11 audit, I-2).
                if (cutJob !== null) this.settleCutAttachedJob(sessionId, cutJob)
                // A task may have put a prompt in the queue while the stop was under way.
                if (!state.resumed) {
                    pausedTasks += await this.pauseTasksWithWaitingPrompts(sessionId)
                    await this.cancelTaskPromptsLeftQueued(sessionId)
                }
                outcome = 'killed'
            }
        } finally {
            this.stops.stopping.delete(sessionId)
        }
        if (outcome === 'detached') {
            // Only what the hub knows by itself: the session is not running here.
            // The full end would settle receipts and titles on half a transcript.
            this.sessionCache.handleSessionEnd({ sid: sessionId, time: Date.now() })
            this.armPendingAbort(sessionId)
            this.holdTasksUntilOnline(sessionId)
        }
        return { outcome, pausedTasks }
    }

    /**
     * A dsh session that runs in a process of an earlier build than the one
     * its machine's runner is of now. Two things make a process one of an
     * earlier build: it did not say that it takes the machine's own routes
     * beside the catalog's (`modelCatalogRoutes`), so its list is short of
     * models on a machine whose own routes another tool wrote — or its
     * wrapper was started from another build of the CLI than the runner runs
     * (`startedCliMtimeMs` of the session against the runner's; a session
     * that says nothing of it was started by a wrapper that could not say it,
     * which is every one from before the field existed). A process the runner
     * starts now is of the build installed now, and takes what the hub plans.
     * Null when the session's process is one to keep: not a dsh session a
     * runner started and the hub may plan for, already of this build, opened
     * again for this build already in this hub's run, a terminal of the
     * user's own, or on a machine where a new process may wait for a
     * permission given by hand.
     */
    private isSessionWrapperOlderThanRunner(session: Session): boolean {
        const machineId = session.metadata?.machineId
        if (!machineId) return false
        const machine = this.getMachineByNamespace(machineId, session.namespace)
        if (!machine?.active) return false
        const sessionMtime = session.metadata?.startedCliMtimeMs
        const runnerMtime = machine.metadata?.startedCliMtimeMs
        // The runner says nothing of its build: nothing to compare the session's with.
        if (typeof runnerMtime !== 'number' || !Number.isFinite(runnerMtime)) return false
        // Of the runner's build: kept. (A session that says nothing of its build is not kept by that.)
        if (typeof sessionMtime === 'number' && Number.isFinite(sessionMtime) && sessionMtime === runnerMtime) return false
        // A build is installed that the runner has not taken yet: that runner still starts the build it runs, so
        // a session is not opened again on it until the runner is of the installed build.
        const installedMtime = machine.metadata?.installedCliMtimeMs
        if (typeof installedMtime === 'number' && Number.isFinite(installedMtime) && installedMtime !== runnerMtime) {
            return false
        }
        return true
    }

    /**
     * What a session is opened again for, as far as this hub's run is
     * concerned: the build its machine's runner is of. A session is opened
     * again once per such build — whatever came of it — so that a process
     * of the build installed now that did not say so is not opened again and
     * again; the next build of the runner is another matter.
     */
    private targetDshRecycleKey(session: Session): string {
        const machineId = session.metadata?.machineId
        const machine = machineId ? this.getMachineByNamespace(machineId, session.namespace) : undefined
        const runnerMtime = machine?.metadata?.startedCliMtimeMs
        return typeof runnerMtime === 'number' && Number.isFinite(runnerMtime)
            ? String(runnerMtime)
            : 'routes'
    }

    /**
     * A dsh session whose process is of an earlier build (see
     * `isSessionWrapperOlderThanRunner`, and the short list of one that did
     * not say it takes the machine's own routes beside the catalog's), on a
     * machine where the hub opens a session again. Null for a process to
     * keep: not a dsh session a runner started and the hub may plan for, of
     * this build, opened again for this build already in this hub's run, a
     * terminal of the user's own, or on a machine where that may wait for a
     * permission given by hand.
     */
    private async earlierDshProcess(sessionId: string, witness?: PermissionWitnessIndex): Promise<Session | null> {
        const session = this.sessionCache.getSession(sessionId)
        const metadata = session?.metadata
        if (!session?.active || !metadata || metadata.flavor !== 'dsh' || !metadata.machineId) return null
        const capabilities = metadata.capabilities
        // One a runner started takes the hub's plan; one started from a terminal is not the runner's to open again.
        if (capabilities?.modelCatalogLaunch !== true) return null
        // A terminal the user typed in is not replaced under their hands.
        if (session.agentState?.startingMode === 'pty') return null
        const targetKey = this.targetDshRecycleKey(session)
        if (this.dshProcessesReplaced.get(sessionId) === targetKey) return null
        const needsBesideUpgrade = capabilities.modelCatalogRoutes !== true
            && await this.modelCatalog.wantsNewDshProcess(metadata.machineId)
        const needsBuildUpgrade = this.isSessionWrapperOlderThanRunner(session)
        if (!needsBesideUpgrade && !needsBuildUpgrade) return null
        return this.newDshProcessNeedsNoByHandPermission(session, witness) ? session : null
    }

    /**
     * Whether a process the machine's runner starts now needs no permission
     * of the operating system that someone would have to give by hand
     * (`MACHINE_CAPABILITIES.StableProcessIdentity`). A runner that does not
     * say so is a new code identity with every build, and macOS asks of each
     * one, once, before its first process touches one of the user's folders —
     * the session would hang on a dialog nobody may be there to answer, with
     * every other process's access to that folder waiting behind it. On such
     * a machine a session is opened again only once a process of the
     * installed build has come up in the same part of the user's home (the
     * first three segments of its path): whatever was asked there was
     * answered.
     */
    private newDshProcessNeedsNoByHandPermission(session: Session, index?: PermissionWitnessIndex): boolean {
        return this.permissionWitnessed(session, index)
    }

    /**
     * What each machine has shown about that permission, built in one pass over
     * the sessions: for every machine, how many sessions count as a witness per
     * build — the build the runner is of, or `any` for a session that cannot say
     * which build it runs. Asking this per session (the shape it had) walked
     * every session of the hub for every session of a plan: O(n²) with nothing
     * awaited, so one press of the button froze the event loop (2026-12-11 audit).
     */
    private permissionWitnessIndex(): PermissionWitnessIndex {
        const index = new Map<string, Map<string, number>>()
        for (const other of this.sessionCache.getSessions()) {
            if (!this.countsAsPermissionWitness(other)) continue
            const machineId = other.metadata!.machineId!
            const build = other.metadata!.startedCliMtimeMs
            const key = typeof build === 'number' && Number.isFinite(build) ? String(build) : 'any'
            const forMachine = index.get(machineId) ?? new Map<string, number>()
            forMachine.set(key, (forMachine.get(key) ?? 0) + 1)
            index.set(machineId, forMachine)
        }
        return index
    }

    /** A session whose process, alive now, answered the dialog for its build: another session of that machine may rely on it. */
    private countsAsPermissionWitness(session: Session): boolean {
        const metadata = session.metadata
        if (session.active !== true || !metadata || metadata.flavor !== 'dsh' || !metadata.machineId) return false
        return metadata.capabilities?.modelCatalogRoutes === true
    }

    /**
     * Whether a process the machine's runner starts now has had the operating
     * system's permission given already: the machine says its code identity is
     * stable, or a process of the build the runner is of has come up on that
     * machine (anywhere on it — the permission is the machine's, and reading it
     * per folder left a session locked while the answer had been given in
     * another folder). A session is never its own witness.
     */
    private permissionWitnessed(session: Session, index?: PermissionWitnessIndex): boolean {
        const machineId = session.metadata?.machineId
        if (!machineId) return false
        const machine = this.getMachineByNamespace(machineId, session.namespace)
        if (machine?.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.StableProcessIdentity) === true) return true
        const targetMtime = typeof machine?.metadata?.startedCliMtimeMs === 'number' && Number.isFinite(machine.metadata.startedCliMtimeMs)
            ? machine.metadata.startedCliMtimeMs
            : null
        const witnesses = (index ?? this.permissionWitnessIndex()).get(machineId)
        if (!witnesses) return false
        const build = session.metadata?.startedCliMtimeMs
        const key = targetMtime === null ? 'any' : String(targetMtime)
        let count = witnesses.get(key) ?? 0
        // It may be one of them itself — the session itself is not the answer it is asking for.
        if (this.countsAsPermissionWitness(session)) {
            const selfKey = typeof build === 'number' && Number.isFinite(build) ? String(build) : 'any'
            if (selfKey === key) count -= 1
        }
        return count > 0
    }

    /**
     * The index one caller asks the permission question through: the one it was
     * given (a run hands every session its plan's own, a sweep round one per
     * round), or one built at the first question and kept for the rest of that
     * caller — a single restart asked the same question twice per run through
     * `restartBlockedBy`, and each ask walked every session of the hub
     * (2026-12-11 audit, R2-04: one run was O(restarts × sessions)).
     */
    private permissionWitnessSource(index?: PermissionWitnessIndex): PermissionWitnessSource {
        if (index !== undefined) return () => index
        let built: PermissionWitnessIndex | undefined
        return () => (built ??= this.permissionWitnessIndex())
    }

    /**
     * Whether the session's process may be ended here and now for a build that came after it: nothing of the session's
     * own is under way (a turn, a request to answer, a job, a history action, a stop its owner asked for, a row put
     * away), it did not fail to come back just before (see `noteDshRecycleFailure`), and the runner can open it again.
     * The list of a session is the one of the process a pick would run it on only when this holds: what is listed is
     * what a pick can put the session on.
     */
    private dshProcessMayBeEndedNow(session: Session): boolean {
        if (!session.active || !this.dshProcessIsIdle(session)) return false
        if (this.stops.stopping.has(session.id) || this.stops.requests.has(session.id)) return false
        if (session.metadata?.lifecycleState === 'archived') return false
        if (this.historyActionsInFlight.has(session.id) || this.archivedForkPending(session.id, session.namespace) || this.openCodeRewindPending(session.id)) return false
        const now = this.idleDshRecycleConfig?.now() ?? Date.now()
        if ((this.dshRecycleRetryAt.get(session.id) ?? 0) > now) return false
        return this.resolveLocalResumeTarget(session.id, session.namespace).type === 'success'
    }

    /**
     * Nothing under way in the session that ending its process would cut: no
     * turn, no request to answer, no work its tools left running, no job of its
     * own *running*. A `running` job row whose heartbeat stopped is a zombie (its
     * supervisor died, its container was restarted, the machine slept) and is
     * not work: three paths read that row as "the session is busy" forever,
     * while the UI read staleness and showed the session idle — the list
     * promising the opposite of the action (2026-12-11 audit). `releaseTurn` is
     * for a caller that ends the turn itself first: a turn and a waiting request
     * are then what it takes, not a reason to leave the session alone.
     *
     * The work of the session's tools (`derivedToolWork`) is not released by
     * `releaseTurn`: an Abort ends a turn, not the background work an agent's
     * tools left behind, which is the one thing a restart would cut in half —
     * and the plan has always said so (`restartPlan.releasedByIncludeBusy`).
     * This side said the session was idle and ended the process anyway: the list
     * promising a gate the action did not ask about (2026-12-11 audit, R-05).
     */
    private dshProcessIsIdle(session: Session, releaseTurn = false): boolean {
        return this.busyReasonOf(session, releaseTurn) === null
    }

    /**
     * What of the session's own is under way, as the plan names it
     * (`busyByOf` → `RestartSkipReason`, `restartPlan.ts`), in the plan's own
     * order: the first one is the one a caller can act on. `releaseTurn` drops
     * the two a turn's end frees (`thinking`, `requests`) and keeps the two it
     * does not (`derived_tool_work`, `session_job_running`).
     *
     * The words are the plan's, not one broad `busy`: the page has its own
     * sentence for each (`restartAll.skip.*`), and a row that said only "busy"
     * told a reader nothing about what to wait for (2026-12-11 audit, R-05).
     */
    private busyReasonOf(
        session: Session,
        releaseTurn = false
    ): 'busy_turn' | 'agent_request_pending' | 'derived_tool_work' | 'session_job_running' | null {
        if (!releaseTurn) {
            if (session.thinking === true) return 'busy_turn'
            if (Object.keys(session.agentState?.requests ?? {}).length > 0) return 'agent_request_pending'
        }
        if (session.derivedToolWork === true) return 'derived_tool_work'
        if (this.store.sessionJobs.getPrimaryLiveRunning(session.id) !== null) return 'session_job_running'
        return null
    }

    /**
     * Ends the process of a dsh session of an earlier build, so that the
     * session runs next in a process of the build installed now — the one its
     * machine's runner starts. Only where that can only go well: the session
     * is idle, nothing of its history is under way, and the runner can bring
     * the session back (one it could not is left as it is). Whether the
     * session's process is gone.
     */
    private async endEarlierDshProcess(session: Session, witness?: PermissionWitnessSource): Promise<boolean> {
        const end = await this.endProcessForReopen(session, {
            requireIdle: true,
            requireOldBuild: true,
            markReplaced: true,
            backoff: true,
            ...(witness === undefined ? {} : { witness }),
        })
        return end.ended
    }

    /**
     * Why a restart of this session here and now would not be right — null when
     * it would be. **The one verdict for both sides of the button**: the plan the
     * page reads (`planRestartOf` → `restartPlan.ts`) and the endpoint that acts
     * (`restartSessionNow`) ask this, in this order, so that what the list
     * promises is what the run does. 2026-12-11 audit: the two had drifted — the
     * macOS permission gate, `not_dsh`, `pty`, `shared_process`, a terminal's
     * process and a runner that is not up were in the plan only, and a single
     * restart (which never went through the plan) acted on all of them.
     *
     * - `busy: 'all'` — nothing of the session's own may be under way.
     * - `busy: 'turn'` — the caller ends a turn itself first: a turn and a
     *   waiting request may be there, a background job and the work an agent's
     *   tools left may not (an Abort does not end those).
     * - `busy: 'none'` — nothing runs in the session: what is left on a row with
     *   no process behind it is not work a restart would cut.
     *
     * A failure of a *background* recycle is not consulted: the sweep's backoff
     * (`dshRecycleRetryAt`) says when the sweep may look again, not whether the
     * person who asked for this session may. Their own repeat is bounded by
     * `lastRestartAt` (`minIntervalMs`) instead (2026-12-11 audit: a restart that
     * failed once locked its owner out for five minutes and reported
     * `retry_pending`, a reason neither the route nor the dialog knew).
     */
    private restartBlockedBy(
        session: Session,
        opts: { busy: 'all' | 'turn' | 'none'; allowStopped?: boolean; witness?: PermissionWitnessSource } = { busy: 'all' }
    ): string | null {
        if (session.active !== true && opts.allowStopped !== true) return 'not_running'
        if (session.metadata?.lifecycleState === 'archived') return 'archived'
        if (!session.metadata?.machineId) return 'no_machine'
        // The gates of the plan's verdict table, in the plan's own order: a session it queues must be one this would
        // end, one it skips must be left alone, and the first reason either finds must be the same reason.
        if (session.metadata.flavor !== 'dsh') return 'not_dsh'
        const startedByRunner = session.metadata.startedBy === 'runner'
            || session.metadata.capabilities?.modelCatalogLaunch === true
        if (!startedByRunner) return 'not_runner_started'
        if (session.agentState?.startingMode === 'pty') return 'pty'
        if (session.metadata.capabilities?.concurrentClients === true) return 'shared_process'
        if (this.resolveLocalResumeTarget(session.id, session.namespace).type !== 'success') return 'no_resume_target'
        if (this.stops.stopping.has(session.id) || this.stops.requests.has(session.id)) return 'stop_in_flight'
        if (opts.busy !== 'none') {
            // The plan's word for what holds it, not one broad `busy`: the page has a sentence per gate, and the two
            // `includeBusy` does not release are the two it must not be told are released (2026-12-11 audit, R-05).
            const busy = this.busyReasonOf(session, opts.busy === 'turn')
            if (busy !== null) return busy
        }
        if (this.historyActionsInFlight.has(session.id)) return 'history_action_in_flight'
        if (this.archivedForkPending(session.id, session.namespace)) return 'archived_fork_pending'
        if (this.openCodeRewindPending(session.id)) return 'opencode_rewind_pending'
        const machine = this.getMachineByNamespace(session.metadata.machineId, session.namespace)
        if (!machine || machine.active !== true || machine.runnerState?.status !== 'running') return 'machine_offline'
        // A runner that has not taken the build on disk starts the same old build
        // again: the restart would report success and change nothing.
        const installed = machine.metadata?.installedCliMtimeMs
        const runnerBuild = machine.metadata?.startedCliMtimeMs
        if (typeof installed === 'number' && Number.isFinite(installed)
            && typeof runnerBuild === 'number' && Number.isFinite(runnerBuild)
            && installed !== runnerBuild) {
            return 'runner_not_on_installed_build'
        }
        // macOS asks each code identity once, by hand, before its first process
        // touches one of the user's folders: a process started here can hang on a
        // dialog nobody is there to answer, with every other process of that
        // machine waiting behind it. The plan has always said so; this side did
        // not, and the single-session route does not go through the plan at all.
        // The index comes from the caller (`opts.witness`): a run builds it once
        // for all of its sessions, and this gate is asked more than once per one.
        if (!this.newDshProcessNeedsNoByHandPermission(session, opts.witness?.())) return 'permission_needed'
        return null
    }

    /**
     * Ends the session's process so that the session is opened again in a process of the build its machine's runner
     * starts now — the one thing a recycle (see `endEarlierDshProcess`) and a restart of the session both need, and
     * what the two ask of it differently:
     *
     * - `requireIdle` — nothing of the session's own may be under way (`dshProcessMayBeEndedNow`, which ends in
     *   `dshProcessIsIdle`). The sweep and the message/pick paths ask for it; a restart that ended the turn itself does
     *   not, and takes the interruption: the gates a turn does not decide — a stop, history work, an archive, the resume
     *   target, the machine — still hold there.
     * - `requireOldBuild` — the process must be of an earlier build than the one the runner starts (`earlierDshProcess`),
     *   which is what a recycle is for. A restart ends the process whatever build it is of.
     * - `markReplaced` — take the session as opened again for this build in this hub's run, once (see
     *   `dshProcessesReplaced`), and take that back when the attempt does not come off. A restart that a person asked
     *   for is not held to once per build.
     *
     * Whether the session's process is gone.
     */
    private async endProcessForReopen(
        session: Session,
        opts: { requireIdle: boolean; requireOldBuild: boolean; markReplaced: boolean; backoff: boolean; witness?: PermissionWitnessSource }
    ): Promise<EndForReopenResult> {
        const sessionId = session.id
        const namespace = session.namespace
        const live = this.sessionCache.getSession(sessionId)
        if (!live) return { ended: false, reason: 'session_not_found' }
        // One path ends one process — and this is taken before the first await, because
        // both paths can pass the gates below and then both ask the runner (a sweep
        // waiting for `earlierDshProcess` while a restart walks in). Two ends of one
        // process is what leaves a session with none (2026-12-11 audit).
        if (this.endsInFlight.has(sessionId)) {
            console.info(`[dsh-recycle] session ${sessionId}: another path is ending its process; this one leaves it alone`)
            return { ended: false, reason: 'end_in_flight' }
        }
        this.endsInFlight.add(sessionId)
        try {
            // Its owner may have stopped it, put it away or started something in it since the caller looked: the same
            // conditions as the list and the pick ask (see `dshProcessMayBeEndedNow`) — or, where the caller ended what
            // was under way itself, the ones a turn does not decide.
            const blocked = opts.requireIdle
                ? (this.dshProcessMayBeEndedNow(live) ? null : 'blocked')
                : this.restartBlockedBy(live, { busy: 'turn', ...(opts.witness === undefined ? {} : { witness: opts.witness }) })
            if (blocked !== null) return { ended: false, reason: blocked }
            const meta = live.metadata
            if (!meta || !meta.machineId) return { ended: false, reason: 'no_machine' }
            // A process of the build the runner starts already: nothing to end for.
            if (opts.requireOldBuild && await this.earlierDshProcess(sessionId, opts.witness?.()) === null) return { ended: false, reason: 'not_old_build' }
            // Once per runner build in this hub's run — and the mark is taken back when the attempt does not come off (see below).
            const replacedKey = this.targetDshRecycleKey(live)
            if (opts.markReplaced) this.dshProcessesReplaced.set(sessionId, replacedKey)
            // A stop of the owner's that is already here is the one that counts: this must not
            // replace it, or the state it is watched through is lost and its finally no longer matches.
            const state: ForceStopUnderWay = this.stops.stopping.get(sessionId)
                ?? { askedAt: 0, processEnded: false, resumed: false, reportedEnd: false }
            if (!this.stops.stopping.has(sessionId)) this.stops.stopping.set(sessionId, state)
            let attempt: EndAttempt = 'refused'
            let ended = false
            let socketLeft = true
            try {
                console.info(`[dsh-recycle] session ${sessionId}: ${opts.requireOldBuild ? 'its process is of an earlier build; ' : ''}the runner of ${meta.machineId} is asked to end it`)
                attempt = await this.endSessionProcess(sessionId, namespace, meta, state)
                // Only a question that went unanswered is worth asking a second way, by process number. `refused` means
                // the runner was never asked: the process is one the hub does not end (a terminal's, a wrapper several
                // sessions share), and the number of that very process is what the guards protect — going round them
                // here is how a shared wrapper or a user's own terminal was killed by a session restart (2026-12-11
                // audit, P0; the terminal's process is the one whose row carries `hostPid` and nothing else).
                ended = attempt === 'stopped' || attempt === 'already_gone'
                if (!ended && attempt === 'unknown' && !state.askedByPid) {
                    ended = await this.endProcessOfRecord(sessionId, meta, namespace, state)
                }
                if (ended) {
                    state.processEnded = true
                    // Kept: an end report from the process that was ended can still arrive after the one that came.
                    this.endedProcesses.set(sessionId, { ...this.processOfRecord(live), at: Date.now() })
                    socketLeft = await this.settleEndedProcess(sessionId, state)
                }
                console.info(`[dsh-recycle] session ${sessionId}: ${ended ? 'its process is ended' : `its process is not ended (the runner said ${state.lastStatus ?? attempt})`}`)
            } catch (error) {
                console.warn(`[MODEL CATALOG] the process of dsh session ${sessionId} could not be ended to open it on the installed build (${error instanceof Error ? error.message : String(error)})`)
            } finally {
                if (this.stops.stopping.get(sessionId) === state) this.stops.stopping.delete(sessionId)
            }
            if (!ended) {
                // Taken back: the next look may try again — after a while, and longer after each failure. A restart a
                // person asked for does not write the sweep's backoff: it would lock them out of the session for five
                // minutes over one transient failure, and its own repeat is bounded by `minIntervalMs` (2026-12-11 audit).
                if (opts.markReplaced && this.dshProcessesReplaced.get(sessionId) === replacedKey) this.dshProcessesReplaced.delete(sessionId)
                if (opts.backoff) this.noteDshRecycleFailure(sessionId)
                return { ended: false, reason: attempt }
            }
            this.dshRecycleAttempts.delete(sessionId)
            this.dshRecycleRetryAt.delete(sessionId)
            // The runner says the process is gone, and the session's own connection is still here: that process may still be serving
            // it, and a second one on the same dsh session is worse than a session left on the old build.
            if (!socketLeft && this.messageService.hasCliSocket(sessionId)) {
                console.warn(`[dsh-recycle] session ${sessionId}: its process was reported gone and its connection is still here; it is left as it is`)
                return { ended: false, reason: 'socket_left' }
            }
            this.endWhatTheProcessLeft(sessionId)
            const stillActive = this.sessionCache.getSession(sessionId)?.active === true
            return stillActive ? { ended: false, reason: 'still_active' } : { ended: true }
        } finally {
            this.endsInFlight.delete(sessionId)
        }
    }

    /** A recycle that did not come off: the next look waits, and longer after each one (5 min, 10, 20, ... at most an hour). */
    private noteDshRecycleFailure(sessionId: string): void {
        const attempts = (this.dshRecycleAttempts.get(sessionId) ?? 0) + 1
        const now = this.idleDshRecycleConfig?.now() ?? Date.now()
        const retryAt = now + Math.min(3_600_000, 300_000 * 2 ** (attempts - 1))
        this.dshRecycleAttempts.set(sessionId, attempts)
        this.dshRecycleRetryAt.set(sessionId, retryAt)
        // Said out loud, at the prefix this state has always been written under: the wait is otherwise invisible, and
        // "who is in a five-to-sixty-minute backoff, and why" was a question the log could not answer at all — the
        // audit of v29.241 could only see the successes (2026-12-11 audit, D6).
        console.warn(`[dsh-recycle] session ${sessionId}: it did not come back on the installed build ${attempts} time(s); not looked at again for ${Math.round((retryAt - now) / 1000)} s`)
    }

    /**
     * Asked to end the session, the runner would not say its process is gone —
     * though it signalled it. Asked about the process the hub has on record —
     * by its number, with the start marker that makes it that process and no
     * other — the runner says whether that one went, and ends it if it is
     * still there. (2026-12-10, live: a wrapper that went all the same was
     * answered "still alive", and the session was left with no process.)
     * Whether it is gone.
     */
    private async endProcessOfRecord(sessionId: string, meta: NonNullable<Session['metadata']>, namespace: string, state: ForceStopUnderWay): Promise<boolean> {
        const machineId = meta.machineId
        const hostPid = meta.hostPid
        if (!machineId || typeof hostPid !== 'number' || hostPid <= 0) return false
        try {
            state.askedByPid = true
            state.lastStatus = await this.rpcGateway.stopRunnerSession(machineId, `PID-${hostPid}`, {
                timeoutMs: FORCE_STOP_STOP_TIMEOUT_MS,
                namespace,
                ...(meta.hostStartMarker ? { processStartMarker: meta.hostStartMarker } : {}),
            })
            return state.lastStatus === 'stopped' || state.lastStatus === 'already_gone'
        } catch (error) {
            console.warn(`[dsh-recycle] the runner could not be asked whether process ${hostPid} of dsh session ${sessionId} is gone (${error instanceof Error ? error.message : String(error)})`)
            return false
        }
    }

    /**
     * The session's process was ended, and a report of life that came in
     * after that (the last of its connection, handled before its going was)
     * must not keep the row running with no process behind it until that
     * times out: the row says the session is over, as it is. A process that
     * is in fact connected is left alone.
     */
    private endWhatTheProcessLeft(sessionId: string): void {
        if (this.sessionCache.getSession(sessionId)?.active === true && !this.messageService.hasCliSocket(sessionId)) {
            this.handleSessionEnd({ sid: sessionId, time: Date.now(), reason: 'terminated' })
        }
    }

    /** The process a session's row names now: what a process that comes after the one ended differs in. */
    private processOfRecord(session: Session): ProcessOfRecord {
        const metadata = session.metadata
        return {
            ...(typeof metadata?.hostPid === 'number' ? { hostPid: metadata.hostPid } : {}),
            ...(metadata?.hostStartMarker ? { hostStartMarker: metadata.hostStartMarker } : {}),
        }
    }

    /**
     * Whether the session's row names a process that came after the one it named in `before`. The number the process was
     * given is what tells them apart; where neither side has one, the start marker, and only a process whose CLI socket
     * is here is counted (one that is not could be the last of the process that went).
     *
     * False when nothing tells them apart — no number and no marker on either side. A row that names nothing cannot be
     * evidence of the process that came, and taking it as one is how a row left running by a dead process was reported
     * as a session that came back (v29.223 incident, 2026-12-11 audit). The caller that has nothing to compare keeps its
     * own evidence instead (see `restartSessionOnce`), rather than the wait answering on a silence.
     *
     * A process of the build the machine's runner starts now is the one a restart opened: that is the runner's build, or
     * the build installed on the machine — a runner that has not taken it yet starts it all the same. Only a build that
     * is neither is a process that came back to say it is alive.
     */
    private cameAfterEndedProcess(session: Session, before: ProcessOfRecord): boolean {
        const metadata = session.metadata
        const nowPid = typeof metadata?.hostPid === 'number' ? metadata.hostPid : undefined
        const nowMarker = metadata?.hostStartMarker
        const sameNamed = typeof before.hostPid === 'number' || nowPid !== undefined
            ? before.hostPid === nowPid
            : before.hostStartMarker === nowMarker
        if (sameNamed) return false
        const namesSomething = nowPid !== undefined || nowMarker !== undefined || before.hostPid !== undefined || before.hostStartMarker !== undefined
        const machineId = metadata?.machineId
        const machine = machineId ? this.getMachineByNamespace(machineId, session.namespace) : undefined
        const runnerMtime = machine?.metadata?.startedCliMtimeMs
        const installedMtime = machine?.metadata?.installedCliMtimeMs
        const build = metadata?.startedCliMtimeMs
        const isNewBuild = typeof build === 'number' && Number.isFinite(build)
            && ((typeof runnerMtime === 'number' && Number.isFinite(runnerMtime) && build === runnerMtime)
                || (typeof installedMtime === 'number' && Number.isFinite(installedMtime) && build === installedMtime))
        const saysItsBuild = typeof build === 'number' && Number.isFinite(build)

        if (!namesSomething) return isNewBuild
        // A marker that differs only counts with the socket here: without one it is the last word of the process that went.
        if (!sameNamed && before.hostPid === undefined && nowPid === undefined
            && before.hostStartMarker !== nowMarker && !this.messageService.hasCliSocket(session.id)) {
            return false
        }
        // A different process is the one that came — unless it says a build that is neither the runner's nor the
        // installed one, which is a process of an earlier build come back to say it is alive.
        if (saysItsBuild) return isNewBuild
        return true
    }

    private async waitForNewProcess(sessionId: string, before: ProcessOfRecord, timeoutMs: number): Promise<boolean> {
        const until = Date.now() + timeoutMs
        for (;;) {
            // The row as the cache has it: what a process writes of itself arrives there (a socket's update-session),
            // and asking the database sixty times for it would say nothing more.
            const session = this.sessionCache.getSession(sessionId)
            // Positive evidence only: a row that is running and names nothing is not a process that came.
            if (session?.active === true && this.cameAfterEndedProcess(session, before) === true) return true
            if (Date.now() >= until) return false
            await new Promise((resolve) => setTimeout(resolve, this.restartConfig.pollMs))
        }
    }

    /**
     * Opens a session again whose process was just ended (see
     * `endEarlierDshProcess`): the runner starts it from the build installed
     * now, on what the session's row says. Whether it came back.
     */
    private async resumeEndedSession(
        session: Session,
        before: ProcessOfRecord = this.processOfRecord(session),
        opts: { permissionMode?: PermissionMode; confirmProcess?: boolean; refuseArchived?: boolean } = {}
    ): Promise<boolean> {
        // A stop came in while the process was being ended: the session is the owner's to open again, not this.
        if (this.stops.stopping.has(session.id) || this.stops.requests.has(session.id)) {
            console.info(`[dsh-recycle] session ${session.id}: a stop came in while its process was ended; it is not opened again`)
            return false
        }
        // Put away while its process was being ended: opening it again would undo what the person just asked for. The
        // archive route accepts a row that is inactive with a lifecycle state still running — exactly what the end of a
        // restart leaves behind — and `resumeSession` itself clears an archive mark before it spawns, so nothing else
        // would stop this (2026-12-11 audit: an archived session came back alive and kept spending tokens).
        if (opts.refuseArchived === true && this.sessionCache.getSession(session.id)?.metadata?.lifecycleState === 'archived') {
            console.info(`[dsh-recycle] session ${session.id}: it was archived while its process was ended; it is not opened again`)
            return false
        }
        // Opened again already, by whoever came first — in a process that came after the one ended. A row the ended
        // process's own last report of life left running is not that, and opening it again is what is owed.
        if (this.sessionCache.getSession(session.id)?.active === true) {
            if (await this.waitForNewProcess(session.id, before, this.restartConfig.processCameMs)) {
                console.info(`[dsh-recycle] session ${session.id}: opened again on the installed build`)
                return true
            }
            // The process is not there to be asked, and the row's running is the last of it: the row is closed here, so
            // that opening the session again starts a process — a resume of a row that says it is running starts none.
            console.warn(`[dsh-recycle] session ${session.id}: it is said to be running, but not in a process that came after the one ended; it is opened again`)
            this.endWhatTheProcessLeft(session.id)
        }
        // The same again after the wait: the archive may have landed while the row was being watched.
        if (opts.refuseArchived === true && this.sessionCache.getSession(session.id)?.metadata?.lifecycleState === 'archived') {
            console.info(`[dsh-recycle] session ${session.id}: it was archived while its process was ended; it is not opened again`)
            return false
        }
        const resumed = await this.resumeSession(session.id, session.namespace, opts.permissionMode ? { permissionMode: opts.permissionMode } : undefined)
        if (resumed.type !== 'success') {
            console.warn(`[MODEL CATALOG] dsh session ${session.id} was to be opened again on the installed build and did not come back (${resumed.code}); it takes a reopen`)
            return false
        }
        // A row that says the session is up while still naming the process that was ended is the same thing seen from the
        // other side: the answer a person asked for is waited for (`restartSessionNow`), one nobody asked for is not — the
        // sweep takes the runner's word, and its failure to come back is taken back in `reopenEarlierDshProcess`.
        const live = opts.confirmProcess === true ? this.sessionCache.getSession(session.id) : undefined
        if (live?.active === true && this.cameAfterEndedProcess(live, before) !== true
            && !await this.waitForNewProcess(session.id, before, this.restartConfig.processCameMs)) {
            console.warn(`[dsh-recycle] session ${session.id}: it says it is running, and still names the process that was ended; not taken as opened again`)
            return false
        }
        console.info(`[dsh-recycle] session ${session.id}: opened again on the installed build`)
        return true
    }

    /**
     * Ends the process of a dsh session of an earlier build and opens the session again on the installed build (see
     * `endEarlierDshProcess`). `beforeResume` runs once the process is gone and before the session is opened again —
     * where a pick puts what the next process is to run on into the row. Whether the session runs again.
     */
    private reopenEarlierDshProcess(session: Session, beforeResume?: () => void, witness?: PermissionWitnessSource): Promise<boolean> {
        const existing = this.inFlightDshRecycles.get(session.id)
        if (existing) return existing
        const run = (async () => {
            const startedAt = Date.now()
            // The process on record, before it is gone: what tells the one that comes from it (see `waitForNewProcess`).
            const before = this.processOfRecord(session)
            const ended = await this.endEarlierDshProcess(session, witness)
            if (!ended) {
                // Its process is still there: nothing to open again, and the attempt is already taken back and owed a wait
                // (see `endProcessForReopen`). Said as one sentence, which is what the sweep's log has always ended with.
                console.info(`[dsh-recycle] session ${session.id}: keeps the process it has (${Date.now() - startedAt} ms)`)
                return false
            }
            beforeResume?.()
            // A recycle must not undo an archive either: the window between the end of the process and the resume is
            // seconds long, and a session put away in it would come back alive and spend tokens with nobody watching
            // (2026-12-11 audit: the restart path re-checked the archive there, the three recycle paths — sweep, message,
            // pick — did not).
            const again = await this.resumeEndedSession(session, before, { refuseArchived: true })
            if (!again) {
                // Its process is gone and it did not come back: the mark of "opened again for this build" is taken back
                // too, or the session would never be looked at again — it has to be, it is not running at all now.
                this.dshProcessesReplaced.delete(session.id)
                this.noteDshRecycleFailure(session.id)
            }
            console.info(`[dsh-recycle] session ${session.id}: ${again ? 'runs again on the installed build' : 'its process is ended but it did not come back'} (${Date.now() - startedAt} ms)`)
            return again
        })().finally(() => {
            if (this.inFlightDshRecycles.get(session.id) === run) {
                this.inFlightDshRecycles.delete(session.id)
            }
        })
        this.inFlightDshRecycles.set(session.id, run)
        return run
    }

    // ---------------------------------------------------------------------
    // "Restart all sessions": the one-session primitive and the runs of many.
    // ---------------------------------------------------------------------

    /**
     * The switch the hub's environment holds (`HAPI_SESSION_RESTART=off`): the way to stop this without a build. The
     * sweep of idle dsh sessions is another matter, and keeps its own (`HAPI_DSH_IDLE_RECYCLE`).
     */
    private assertSessionRestartEnabled(): void {
        if (process.env.HAPI_SESSION_RESTART !== 'off') return
        throw new SessionRestartRefused('restart_disabled', 'Restarting sessions is switched off on this hub (HAPI_SESSION_RESTART=off)')
    }

    /** The session as the plan reads it (`restartPlan.ts`): the gates' fields, and nothing else. */
    private restartViewOf(session: Session, runningJobs: ReadonlySet<string>): SessionView {
        const metadata = session.metadata
        const startedBy = metadata?.startedBy
        return {
            id: session.id,
            machineId: metadata?.machineId ?? null,
            flavor: metadata?.flavor ?? null,
            active: session.active === true,
            activeAt: session.lastUserMessageAt ?? session.updatedAt,
            lifecycleState: metadata?.lifecycleState ?? null,
            startedBy: startedBy === 'runner' || startedBy === 'terminal' ? startedBy : null,
            modelCatalogLaunch: metadata?.capabilities?.modelCatalogLaunch === true,
            startingMode: session.agentState?.startingMode ?? null,
            concurrentClients: metadata?.capabilities?.concurrentClients === true,
            thinking: session.thinking === true,
            pendingRequestCount: Object.keys(session.agentState?.requests ?? {}).length,
            derivedToolWork: session.derivedToolWork === true,
            startedCliMtimeMs: metadata?.startedCliMtimeMs ?? null,
        }
    }

    /**
     * What a restart of this namespace would do, as the page reads it and as a run acts on it — the same verdict, from
     * the same table (`planRestartSessions`). A restart ends a process: the sessions it cannot end here are in the plan
     * with the reason, not left out.
     */
    private planRestartOf(
        namespace: string,
        opts: { machineIds?: string[]; sessionIds?: string[]; includeBusy?: boolean }
    ): RestartPlan {
        return this.planRestartRunOf(namespace, opts).plan
    }

    /**
     * The same plan, and the permission index it was decided on. A run that goes
     * on to act on this plan hands the index to every session it restarts: the
     * action side asks the same question (`restartBlockedBy`), and building it
     * again per session is what made one run O(restarts × sessions)
     * (2026-12-11 audit, R2-04). A caller that only reads the plan drops it.
     */
    private planRestartRunOf(
        namespace: string,
        opts: { machineIds?: string[]; sessionIds?: string[]; includeBusy?: boolean }
    ): { plan: RestartPlan; witness: PermissionWitnessIndex } {
        const wanted = opts.sessionIds === undefined ? null : new Set(opts.sessionIds)
        // A hub that runs for weeks drops what its restarts and recycles left behind for sessions that are gone: here
        // too, because this is the one path a page reaches on every open (a `dryRun` included) — the sweep is not
        // (2026-12-11 audit, R-14).
        this.forgetRestartStateFromTick()
        const sessions = this.sessionCache.getSessionsByNamespace(namespace)
            .filter((session) => wanted === null || wanted.has(session.id))
        // Live only (see `getPrimaryLiveRunningBySessionIds`): a zombie `running` row must not hold a session against
        // every restart and the sweep for the rest of the hub's run.
        const runningJobs = this.store.sessionJobs.getPrimaryLiveRunningBySessionIds(sessions.map((session) => session.id))
        const runningSessionIds = new Set(runningJobs.keys())
        // …and a zombie row is not nothing: the session is queued, restarted, and its meter still says `running`
        // afterwards. A plan that said `{status: 'queued'}` and nothing else was byte for byte what a clean session
        // looked like, and the page had no way to tell the operator (2026-12-11 audit, I-4). The difference of the
        // same two reads, so the two sets cannot disagree — and the row itself travels with the difference, because
        // clearing one meter is an operator's decision and needs the key and the generation it belongs to
        // (`StaleJobMeter`; the clear endpoint names exactly those three).
        const staleJobMeters = new Map<string, StaleJobMeter>()
        for (const [sessionId, job] of this.store.sessionJobs.getPrimaryRunningBySessionIds(sessions.map((session) => session.id))) {
            if (runningSessionIds.has(sessionId)) continue
            staleJobMeters.set(sessionId, {
                jobKey: job.key,
                ...(job.runId === undefined ? {} : { runId: job.runId }),
                startedAt: job.startedAt,
                heartbeatAt: job.heartbeatAt,
            })
        }
        // Read-only: the plan is what a page asks for before anything happens, and `dryRun` promises it starts nothing
        // (2026-12-11 audit: the resume-target answer wrote a recovered agent session id back to the row). Asked of dsh
        // sessions only: nothing else is ever queued (`not_dsh` comes before this gate in the plan's table), and asking
        // it of the rest read two hundred messages of every old claude/codex row on the hub's own thread, for an answer
        // nothing used (2026-12-11 audit, R-19).
        const resumeTargets = new Set(
            sessions
                .filter((session) => session.metadata?.flavor === 'dsh')
                .filter((session) => this.resolveLocalResumeTarget(session.id, session.namespace, { persist: false }).type === 'success')
                .map((session) => session.id)
        )
        const witness = this.permissionWitnessIndex()
        const archivedFork = new Set(sessions.filter((session) => this.archivedForkPending(session.id, session.namespace)).map((session) => session.id))
        const rewind = new Set(sessions.filter((session) => this.openCodeRewindPending(session.id)).map((session) => session.id))
        const machines: MachineView[] = this.machineCache.getMachinesByNamespace(namespace).map((machine) => ({
            id: machine.id,
            active: machine.active === true,
            runnerState: machine.runnerState ? { status: machine.runnerState.status } : null,
            // What the runner runs now is what a restart opens; `buildAtStart` is the same here — a run re-reads it from
            // `restartCandidates` before each session (see `executeRestartRun`).
            startedCliMtimeMs: machine.metadata?.startedCliMtimeMs ?? null,
            buildAtStart: machine.metadata?.startedCliMtimeMs ?? null,
            installedCliMtimeMs: machine.metadata?.installedCliMtimeMs ?? null,
        }))
        const byId = new Map(sessions.map((session) => [session.id, session] as const))
        const plan = planRestartSessions({
            sessions: sessions.map((session) => this.restartViewOf(session, runningSessionIds)),
            machines,
            runningJobs: runningSessionIds,
            staleJobs: staleJobMeters,
            resumeTargets,
            // Both halves of "a stop is under way": one asked for and not yet being carried out (`requests`), and one
            // that is (`stopping`). A plan that read only the second listed a session as queued while the action side
            // (`restartBlockedBy`, `dshProcessMayBeEndedNow`) would refuse it — the list promising what the run then
            // skips (2026-12-11 audit, C9).
            stopping: new Set([...this.stops.stopping.keys(), ...this.stops.requests.keys()]),
            historyBusy: { actions: this.historyActionsInFlight, archivedFork, rewind },
            gate: {
                // Answered from an index this plan built once: the question is the machine's (a process of the installed
                // build that came up anywhere on it has answered the dialog), and asking it per session walked every
                // session of the hub for every session — O(n²) with the event loop held (2026-12-11 audit).
                needsByHandPermission: (sessionId: string): boolean => {
                    const session = byId.get(sessionId)
                    return session === undefined || !this.permissionWitnessed(session, witness)
                },
            },
            opts: {
                now: this.restartConfig.now(),
                mode: 'batch',
                ...(opts.machineIds === undefined ? {} : { requestedMachineIds: new Set(opts.machineIds) }),
                ...(opts.includeBusy === true ? { includeBusy: true } : {}),
            },
        })
        return { plan, witness }
    }

    /**
     * Ends a session's process and opens the session again in a process of the build its machine's runner starts now —
     * one session, called by the route of a single restart and by the runs of many. The gates are the sweep's
     * (`dshProcessMayBeEndedNow`), said as a reason instead of a silence; a turn under way is ended first when the
     * caller takes the interruption (`includeBusy`); a recycle already on its way for the session is waited for and
     * not done twice. A stop the hub cannot tell from a restart is left alone: `stop_in_flight`.
     */
    async restartSessionNow(
        sessionId: string,
        namespace: string,
        opts: {
            includeBusy?: boolean
            permissionMode?: PermissionMode
            runId?: string
            onPhase?: (phase: 'ending' | 'resuming') => void
            /** The permission index the caller already decided on (`planRestartRunOf`); this builds one if it is not given. */
            witness?: PermissionWitnessSource
        } = {}
    ): Promise<RestartSessionOutcome> {
        const startedAt = this.restartConfig.now()
        this.assertSessionRestartEnabled()
        // One restart of one session at a time, whoever asks: the route of a single restart, a run of many, the recovery
        // at a hub start. A second caller joins the one in flight — two ends of one process leaves the session with
        // none, and a restart takes far longer than the 30-second interval a second caller was once held back by
        // (2026-12-11 audit).
        const already = this.restartInFlight.get(sessionId)
        if (already) {
            const outcome = await already.catch((error: unknown) => ({
                outcome: 'failed' as const,
                code: error instanceof SessionRestartRefused ? error.code : 'restart_failed',
                reason: error instanceof Error ? error.message : String(error),
                ms: this.restartConfig.now() - startedAt,
            }))
            console.info(`[restart-all] run=${opts.runId ?? 'restart-now'} session ${sessionId}: a restart was already on its way; its outcome is taken as this one's (${outcome.outcome})`)
            return outcome
        }
        const attempt = this.restartSessionOnce(sessionId, namespace, opts, startedAt)
        this.restartInFlight.set(sessionId, attempt)
        try {
            return await attempt
        } finally {
            if (this.restartInFlight.get(sessionId) === attempt) this.restartInFlight.delete(sessionId)
        }
    }

    private async restartSessionOnce(
        sessionId: string,
        namespace: string,
        opts: {
            includeBusy?: boolean
            permissionMode?: PermissionMode
            runId?: string
            onPhase?: (phase: 'ending' | 'resuming') => void
            witness?: PermissionWitnessSource
        },
        startedAt: number
    ): Promise<RestartSessionOutcome> {
        // The run this restart belongs to, on every line it writes: a session's lines outlive the run's own phase
        // lines, and without it a line could only be placed by its timestamp between start and done (2026-12-11
        // audit, D3). A restart asked for by a person outside a run keeps `restart-now`, and says so.
        const runId = opts.runId ?? 'restart-now'
        const said = (line: string): void => console.info(`[restart-all] run=${runId} session ${sessionId}: ${line}`)
        const warned = (line: string): void => console.warn(`[restart-all] run=${runId} session ${sessionId}: ${line}`)
        const last = this.lastRestartAt.get(sessionId)
        if (last !== undefined && startedAt - last < this.restartConfig.minIntervalMs) {
            throw new SessionRestartRefused(
                'restart_too_soon',
                `session ${sessionId} was restarted ${startedAt - last} ms ago; the same session is restarted at most every ${this.restartConfig.minIntervalMs} ms`
            )
        }
        const done = (outcome: Omit<RestartSessionOutcome, 'ms'>): RestartSessionOutcome => ({ ...outcome, ms: this.restartConfig.now() - startedAt })
        const live = this.sessionCache.getSessionByNamespace(sessionId, namespace)
        const before = live ? this.processOfRecord(live) : {}

        // A recycle on its way for this session is the one that ends the process: this joins it rather than racing it
        // (two ends of one process is the one thing that would leave a session with none).
        const onItsWay = this.inFlightDshRecycles.get(sessionId)
        if (onItsWay) {
            const joined = await onItsWay.catch(() => false)
            said(`a recycle was already on its way; it ${joined ? 'is done' : 'did not come off'} (${this.restartConfig.now() - startedAt} ms)`)
            const after = this.sessionCache.getSession(sessionId)
            return done({
                outcome: joined ? 'restarted' : 'failed',
                ...(joined ? {} : { code: 'restart_in_flight_failed', reason: 'a recycle for this session did not come off' }),
                ...(before.hostPid === undefined ? {} : { beforeHostPid: before.hostPid }),
                ...(typeof after?.metadata?.hostPid === 'number' ? { afterHostPid: after.metadata.hostPid } : {}),
            })
        }
        if (!live) return done({ outcome: 'skipped', reason: 'session_not_found', code: 'session_not_found' })

        // Nothing runs in a session that is not running: what is left on its row of a turn or a job is not work a restart
        // would cut. A caller that takes the interruption releases the turn it would abort — and nothing else: a
        // background job or the work an agent's tools left outlives the Abort, and a restart is not to cut it
        // (2026-12-11 audit: `includeBusy` queued those in the plan, aborted the turn anyway, and then skipped the
        // session — the work cut and nothing restarted).
        const busy: 'all' | 'turn' = opts.includeBusy === true ? 'turn' : 'all'
        // One index for both times this restart asks the gates (before the Abort and after it), and the run's own when
        // it was handed one: a restart asks the same question twice, and each ask used to walk every session of the
        // hub (2026-12-11 audit, R2-04). Built on the first ask, so a session the earlier gates refuse costs nothing.
        const witness = opts.witness ?? this.permissionWitnessSource()
        const preBlocked = this.restartBlockedBy(live, live.active === true ? { busy, witness } : { busy: 'none', allowStopped: true, witness })
        if (preBlocked !== null) {
            said(`skipped (${preBlocked})`)
            return done({ outcome: 'skipped', reason: preBlocked, ...(before.hostPid === undefined ? {} : { beforeHostPid: before.hostPid }) })
        }
        // Something under way the caller takes the interruption for, and nothing else holds: the turn is ended first.
        // The interval starts here — before the first await of the teardown — so that a second path that reads it while
        // this one is ending a process sees it and stands back.
        this.lastRestartAt.set(sessionId, this.restartConfig.now())
        if (opts.includeBusy === true && (live.thinking || Object.keys(live.agentState?.requests ?? {}).length > 0)) {
            said(`something is under way in it; an Abort goes out first`)
            await this.abortOnceMore(sessionId).catch(() => false)
        }
        const current = this.sessionCache.getSession(sessionId) ?? live
        // The gates again, on the row as it is now: a stop, an archive, a history action or a job may have come in
        // while the Abort was out, and a state that changed under a restart is not one it may go on with.
        const running = current.active === true
        const blocked = this.restartBlockedBy(current, running ? { busy, witness } : { busy: 'none', allowStopped: true, witness })
        if (blocked !== null) {
            said(`skipped (${blocked})`)
            return done({ outcome: 'skipped', reason: blocked, ...(before.hostPid === undefined ? {} : { beforeHostPid: before.hostPid }) })
        }
        // The turn the caller asked to interrupt did not end: ending the process now would cut it in half with the
        // caller believing it was ended on purpose.
        if (opts.includeBusy === true && running && current.thinking === true) {
            said(`skipped (busy_turn)`)
            return done({ outcome: 'skipped', reason: 'busy_turn', ...(before.hostPid === undefined ? {} : { beforeHostPid: before.hostPid }) })
        }

        const processBefore = running ? this.processOfRecord(current) : before
        // A mark that could not be written is not one to end a process on: a hub that goes down between the end and
        // the reopen would leave a session with no process and nobody owing it one (see `resumeInterruptedRestarts`).
        if (!this.markRestartPending(sessionId, namespace, runId)) {
            warned(`the mark that it is owed a process could not be written; it is left as it is`)
            return done({ outcome: 'failed', code: 'mark_not_written', reason: 'the session\'s row could not be marked', ...(processBefore.hostPid === undefined ? {} : { beforeHostPid: processBefore.hostPid }) })
        }
        try {
            if (running) {
                said(`its process is ended`)
                const end = await this.endProcessForReopen(current, { requireIdle: false, requireOldBuild: false, markReplaced: false, backoff: false, witness })
                if (!end.ended) {
                    // Nothing was taken: the session keeps the process it has. The sweep's backoff is not written for a
                    // restart a person asked for — it would lock them out of the session over one transient failure.
                    warned(`its process could not be ended (${end.reason ?? 'unknown'}); it is left as it is`)
                    return done({
                        outcome: 'failed',
                        code: end.reason === 'refused' ? 'process_end_refused' : end.reason === 'socket_left' ? 'socket_left' : 'process_not_ended',
                        reason: end.reason === 'refused'
                            ? 'the hub does not end this process (a terminal\'s, or one several sessions share)'
                            : end.reason === 'socket_left'
                                ? 'its process is gone and its connection is still here'
                                : 'the machine did not confirm the end of the process',
                        ...(processBefore.hostPid === undefined ? {} : { beforeHostPid: processBefore.hostPid }),
                    })
                }
            } else {
                said(`it is not running; it is opened again`)
            }
            opts.onPhase?.('resuming')
            // A row that names no process at all (a CLI from before the field, a row the hub made) leaves nothing to
            // compare a came-back with: the answer the resume itself gave is the whole of it, rather than a wait that
            // could only end in "did not come back".
            const confirmProcess = processBefore.hostPid !== undefined || processBefore.hostStartMarker !== undefined
            const again = await this.resumeEndedSession(current, processBefore, {
                permissionMode: opts.permissionMode,
                confirmProcess,
                refuseArchived: true,
            })
            const after = this.sessionCache.getSession(sessionId)
            if (!again) {
                // Its process is gone and it did not come back. Nothing of the sweep's is written here: this was asked
                // for by a person, and their repeat is bounded by `minIntervalMs`, not by a five-minute lockout.
                warned(`it did not come back`)
                return done({
                    outcome: 'failed',
                    code: 'session_not_resumed',
                    reason: 'the session did not come back in a process of the installed build',
                    ...(processBefore.hostPid === undefined ? {} : { beforeHostPid: processBefore.hostPid }),
                    ...(typeof after?.metadata?.hostPid === 'number' ? { afterHostPid: after.metadata.hostPid } : {}),
                })
            }
            said(`restarted (${this.restartConfig.now() - startedAt} ms)`)
            return done({
                outcome: 'restarted',
                ...(processBefore.hostPid === undefined ? {} : { beforeHostPid: processBefore.hostPid }),
                ...(typeof after?.metadata?.hostPid === 'number' ? { afterHostPid: after.metadata.hostPid } : {}),
            })
        } finally {
            this.clearRestartPending(sessionId, namespace)
        }
    }

    /**
     * The session is owed a process: marked on its row, which outlives this hub's
     * process (see `resumeInterruptedRestarts`). Written with a retry, because
     * the writers around it — the CLI's own `update-session`, a title, an
     * archive undo, a lifecycle tick — bump the version under it, and a mark
     * that silently did not land is a session that goes down with this hub and
     * is never opened again. Whether it is on the row.
     */
    private markRestartPending(sessionId: string, namespace: string, runId: string): boolean {
        return this.writeRestartMark(sessionId, namespace, (metadata) => ({
            ...metadata,
            restartPendingAt: {
                at: this.restartConfig.now(),
                runId,
                by: 'hub',
                ...(typeof metadata.hostPid === 'number' ? { hostPid: metadata.hostPid } : {}),
                ...(typeof metadata.startedCliMtimeMs === 'number' ? { startedCliMtimeMs: metadata.startedCliMtimeMs } : {}),
            },
        }))
    }

    /** The session is no longer owed one: the mark is taken off its row. Whether it is off. */
    private clearRestartPending(sessionId: string, namespace: string): boolean {
        return this.writeRestartMark(sessionId, namespace, (metadata) => {
            const { restartPendingAt: _owed, ...rest } = metadata
            return rest
        })
    }

    /**
     * One metadata write for the restart's mark, retried on a lost version race
     * (`version_mismatch`) — the same shape as `markSessionArchivedFromHub`. A
     * write that still does not land is said out loud: the two failure modes
     * here are a session that is never opened again and a healthy session that
     * is opened again behind the user's back.
     */
    private writeRestartMark(
        sessionId: string,
        namespace: string,
        build: (metadata: NonNullable<Session['metadata']>) => NonNullable<Session['metadata']>
    ): boolean {
        for (let attempt = 0; attempt < RESTART_MARK_ATTEMPTS; attempt += 1) {
            const session = attempt === 0
                ? this.sessionCache.getSession(sessionId)
                : this.sessionCache.refreshSession(sessionId) ?? this.sessionCache.getSession(sessionId)
            const metadata = session?.metadata
            if (!session || !metadata) {
                console.warn(`[restart-all] session ${sessionId}: its row is gone; the mark of what it is owed is not written`)
                return false
            }
            const result = this.store.sessions.updateSessionMetadata(sessionId, build(metadata), session.metadataVersion, namespace, { touchUpdatedAt: false })
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return true
            }
            if (result.result !== 'version-mismatch') {
                console.warn(`[restart-all] session ${sessionId}: its row would not take the mark of what it is owed (${result.result})`)
                return false
            }
        }
        console.warn(`[restart-all] session ${sessionId}: its row would not take the mark of what it is owed after ${RESTART_MARK_ATTEMPTS} tries (version_mismatch)`)
        return false
    }

    /**
     * Starts a run: the plan of what is restarted and why the rest is not, then the restarts themselves — at most
     * `perMachine` at a time on one machine and `global` in the run, because each one ends a process and starts another
     * and a machine's runner is one process. One run per namespace at a time: a second is refused (409), not queued.
     * `dryRun` answers the plan and starts nothing.
     */
    async startSessionRestartRun(
        namespace: string,
        opts: { machineIds?: string[]; sessionIds?: string[]; includeBusy?: boolean; dryRun?: boolean } = {}
    ): Promise<{ runId: string; plan: RestartPlan; status: 'queued' | 'running' }> {
        this.assertSessionRestartEnabled()
        // A run of this namespace is taken until nothing of it is in flight any more — a cancelled or timed out run keeps
        // its slot while its last sessions are still being ended and opened, because those are the processes a second run
        // would end under the first one's feet (2026-12-11 audit: cancel freed the slot while three restarts were in the
        // air, and the next run ended the processes the first one had just opened).
        const taken = this.restartRunByNamespace.get(namespace)
        if (taken !== undefined) {
            const running = this.restartRuns.get(taken)
            const active = this.restartRunActive.get(taken) ?? 0
            if (running !== undefined && (running.state === 'running' || active > 0)) {
                throw new SessionRestartRefused('run_in_progress', `a restart of ${running.total} session(s) is already running for ${namespace} (${running.runId})`)
            }
            this.restartRunByNamespace.delete(namespace)
        }
        const { plan, witness } = this.planRestartRunOf(namespace, opts)
        const runId = `restart-${randomUUID()}`
        if (opts.dryRun === true) {
            // A dry run is not a run: no id (a later GET of it would 404), and the word says so (2026-12-11 audit, D14).
            console.info(`[restart-all] phase=planned dry-run total=${plan.counts.total} queued=${plan.counts.queued} skipped=${plan.counts.skipped}`)
            return { runId, plan, status: 'queued' }
        }
        const run: RestartRun = {
            runId,
            namespace,
            state: 'running',
            total: plan.decisions.length,
            done: 0,
            startedAt: this.restartConfig.now(),
            results: plan.decisions.map((decision) => ({
                sessionId: decision.sessionId,
                machineId: decision.machineId,
                flavor: plan.candidates.find((candidate) => candidate.sessionId === decision.sessionId)?.flavor ?? '',
                status: decision.status === 'queued' ? 'queued' : 'skipped',
                ...(decision.reason === undefined ? {} : { reason: decision.reason }),
            })),
        }
        // The skipped ones are done already: nothing will happen to them.
        run.done = run.results.filter((result) => result.status === 'skipped').length
        this.restartRuns.set(runId, run)
        this.restartRunActive.set(runId, 0)
        // What a page asks for is the run of the moment and the last few: the rest is kept only as long as it is asked
        // about (see `pruneRestartRuns`, which the inactivity tick runs as well — a hub can go days between two runs).
        this.pruneRestartRuns(this.restartConfig.now())
        this.restartRunByNamespace.set(namespace, runId)
        console.info(`[restart-all] run=${runId} phase=start total=${run.total} queued=${plan.candidates.length} skipped=${plan.counts.skipped}`)
        // Nothing waits on this promise: a throw out of it would be an unhandled rejection with nothing in the log but
        // a run that stopped (`executeRestartRun` settles its own rows in a `finally`, so the run is not lost — what is
        // lost is the reason). Said here, and the hub goes on (2026-12-11 audit, R-18).
        // The plan's own permission index goes with the run: every session it restarts is decided on that one read of
        // the sessions, not on a fresh one per session (2026-12-11 audit, R2-04).
        void this.executeRestartRun(run, plan.candidates, opts.includeBusy === true, witness).catch((error: unknown) => {
            console.warn(`[restart-all] run=${runId} phase=done the run threw (${error instanceof Error ? error.message : String(error)})`)
        })
        return { runId, plan, status: 'running' }
    }

    /**
     * The runs a page no longer asks about: the ones past their age and count,
     * and the tombstones that answer a page still polling a dropped one.
     *
     * Run when a run starts, and on the inactivity tick. The second is what the
     * first cannot do: a hub that runs for a day between two presses of the
     * button kept every run it made in between, and a page polling a run it had
     * dropped was answered 404 for as long as the hub lived — the client then
     * retried a run that was over (2026-12-11 audit, R2-05).
     */
    private pruneRestartRuns(now: number): void {
        // An engine built without its constructor (a test that seeds what the tick reaches for) has none of these.
        if (this.restartRuns === undefined || this.restartTombstones === undefined) return
        while (this.restartRuns.size > RESTART_RUNS_KEPT) {
            const oldest = [...this.restartRuns.values()]
                .filter((kept) => kept.state !== 'running' && now - (kept.finishedAt ?? kept.startedAt) > RESTART_RUN_KEEP_MS)
                .sort((a, b) => a.startedAt - b.startedAt)[0]
            if (!oldest) break
            this.restartRuns.delete(oldest.runId)
            // Dropped from the table, not forgotten: a page still polling this run is told how it ended rather than
            // that the hub has never heard of it (`getExpiredSessionRestartRun`).
            this.restartTombstones.set(oldest.runId, oldest)
        }
        for (const [runId, tomb] of [...this.restartTombstones]) {
            if (now - (tomb.finishedAt ?? tomb.startedAt) > RESTART_TOMBSTONE_KEEP_MS) this.restartTombstones.delete(runId)
        }
        while (this.restartTombstones.size > RESTART_TOMBSTONES_KEPT) {
            const oldest = [...this.restartTombstones.entries()].sort((a, b) => a[1].startedAt - b[1].startedAt)[0]
            if (!oldest) break
            this.restartTombstones.delete(oldest[0])
        }
    }

    private async executeRestartRun(
        run: RestartRun,
        candidates: RestartCandidate[],
        includeBusy: boolean,
        witness: PermissionWitnessIndex
    ): Promise<void> {
        const timeoutMs = Math.ceil(candidates.length / this.restartConfig.perMachine) * this.restartConfig.perSessionBudgetMs + this.restartConfig.runHeadroomMs
        const waiting = [...candidates]
        const onMachine = new Map<string, number>()
        let active = 0
        this.restartRunActive.set(run.runId, 0)
        const timer = setTimeout(() => {
            // A run the user cancelled stays cancelled: the timer must not relabel it as one that ran out of time
            // (the two read as different things on the page).
            if (run.state !== 'running') return
            run.state = 'timed_out'
            // The sessions it never started are answered for now, while the ones in flight are still being ended and
            // opened: a row left `queued` under a run that is over reads as "waiting" on every page that asks.
            const settled = this.settleUnstartedRows(run, 'run_timed_out')
            // The slot is **not** given up here. A timeout says nothing about the sessions it already started: their
            // processes are still being ended and opened, and a second run let in now would end what this one just
            // opened and read the plan again inside the 30-second interval — the very hole the cancel path closed by
            // keeping its slot (`startSessionRestartRun` reads `restartRunActive` of the taken run). It goes with the
            // run's own `finally`, when the last restart in flight is done (2026-12-11 audit, R-08).
            console.warn(`[restart-all] run=${run.runId} phase=timeout after ${timeoutMs} ms; ${waiting.length} not started, ${settled} settled`)
        }, timeoutMs)
        timer.unref?.()
        try {
            await new Promise<void>((resolve) => {
                const pump = (): void => {
                    // A cancelled or timed out run starts nothing more: what is in flight is not interrupted (it is
                    // ending a process, and half of that is worse than none).
                    while (run.state === 'running' && active < this.restartConfig.global && waiting.length > 0) {
                        const at = waiting.findIndex((candidate) => (onMachine.get(candidate.machineId) ?? 0) < this.restartConfig.perMachine)
                        if (at < 0) break
                        const candidate = waiting.splice(at, 1)[0]!
                        // A seam for a test that needs the machine to change between two candidates (see `restartConfig`).
                        // Guarded: it runs between taking the candidate out of the queue and counting it as in flight, so
                        // a throw here would drop one candidate unaccounted for and, worse, leave the pump with a
                        // promise nobody rejects — the run then waits for a timeout that has the run's own count wrong
                        // (2026-12-11 audit, R-18).
                        try {
                            this.restartConfig.beforeCandidate?.(candidate)
                        } catch (error) {
                            console.warn(`[restart-all] run=${run.runId} session ${candidate.sessionId}: the run's own hook threw (${error instanceof Error ? error.message : String(error)})`)
                        }
                        // The build the machine's runner was of when this was planned (or, for a row planned without
                        // one, now): a machine that changed under the run opens what the run did not plan for.
                        const changedBuild = runBuildChanged(
                            candidate,
                            this.getMachineByNamespace(candidate.machineId, run.namespace)?.metadata?.startedCliMtimeMs
                        )
                        if (changedBuild) {
                            console.info(`[restart-all] run=${run.runId} session ${candidate.sessionId}: the runner of ${candidate.machineId} is of another build than the one this run planned on; it is left alone`)
                            this.settleRestartResult(run, run.results.find((row) => row.sessionId === candidate.sessionId), {
                                outcome: 'skipped', reason: 'runner_build_changed', ms: 0,
                            })
                            continue
                        }
                        const result = run.results.find((row) => row.sessionId === candidate.sessionId)
                        if (result) result.status = 'ending'
                        onMachine.set(candidate.machineId, (onMachine.get(candidate.machineId) ?? 0) + 1)
                        active += 1
                        this.restartRunActive.set(run.runId, active)
                        void this.restartSessionNow(candidate.sessionId, run.namespace, {
                            includeBusy,
                            runId: run.runId,
                            // The plan's index, built once for the run: the action side asks the same question of the
                            // same sessions (see `planRestartRunOf`).
                            witness: () => witness,
                            onPhase: (phase: 'ending' | 'resuming') => { if (result) result.status = phase },
                        })
                            .then(
                                (outcome) => this.settleRestartResult(run, result, outcome),
                                (error: unknown) => {
                                    const code = (error as { code?: unknown } | null)?.code
                                    // A refusal the caller could have known about is not a failure of the run: the session
                                    // was restarted a moment ago (`restart_too_soon`) and is left alone, as a skipped row
                                    // says, rather than reported as something that went wrong.
                                    if (code === 'restart_too_soon') {
                                        this.settleRestartResult(run, result, { outcome: 'skipped', reason: 'restart_too_soon', ms: 0 })
                                        return
                                    }
                                    this.settleRestartResult(run, result, {
                                        outcome: 'failed',
                                        code: code !== undefined ? String(code) : 'restart_failed',
                                        reason: error instanceof Error ? error.message : String(error),
                                        ms: 0,
                                    })
                                }
                            )
                            .finally(() => {
                                onMachine.set(candidate.machineId, (onMachine.get(candidate.machineId) ?? 1) - 1)
                                active -= 1
                                this.restartRunActive.set(run.runId, active)
                                pump()
                            })
                    }
                    if (active === 0) resolve()
                }
                pump()
            })
        } finally {
            clearTimeout(timer)
            // A session the run never started is answered for: it stays `queued` no more. A cancelled or timed out run
            // otherwise left rows the page reads as "waiting" in a run that has ended — `done < total` forever — and the
            // client's "retry the failed N" counts only `failed` rows, so they were neither retried nor explained
            // (2026-12-11 audit).
            this.settleUnstartedRows(run, run.state === 'cancelled' ? 'run_cancelled' : 'run_timed_out')
            run.state = run.state === 'running' ? 'done' : run.state
            // Every row is settled: what the page counts and what it shows are the same rows.
            run.done = run.total
            run.finishedAt = this.restartConfig.now()
            this.restartRunActive.delete(run.runId)
            if (this.restartRunByNamespace.get(run.namespace) === run.runId) this.restartRunByNamespace.delete(run.namespace)
            const counts = { restarted: 0, skipped: 0, failed: 0 }
            for (const result of run.results) {
                if (result.status === 'restarted') counts.restarted += 1
                else if (result.status === 'failed') counts.failed += 1
                else if (result.status === 'skipped') counts.skipped += 1
            }
            console.info(`[restart-all] run=${run.runId} phase=done state=${run.state} total=${run.total} done=${run.done} restarted=${counts.restarted} skipped=${counts.skipped} failed=${counts.failed} (${run.finishedAt - run.startedAt} ms)`)
        }
    }

    /**
     * The rows of a run that nothing is going to happen to: the run was cancelled
     * or ran out of time before they were started. They are `skipped` with the
     * reason, not left `queued` — a run whose rows still say they are waiting
     * after it has ended is one the page contradicts itself about, and the
     * client's "retry the failed N" neither retries nor explains them
     * (2026-12-11 audit). Nothing in flight is touched: that is still ending a
     * process. How many were settled.
     */
    private settleUnstartedRows(run: RestartRun, reason: 'run_cancelled' | 'run_timed_out'): number {
        let settled = 0
        for (const result of run.results) {
            if (result.status !== 'queued') continue
            result.status = 'skipped'
            result.reason = reason
            settled += 1
        }
        if (settled > 0) run.done += settled
        return settled
    }

    private settleRestartResult(run: RestartRun, result: RestartRunResult | undefined, outcome: RestartSessionOutcome): void {
        // A row that is not in the run is a report that has nowhere to go: counting it would make `done` and the rows
        // the page shows disagree, and a second report for one row would count it twice (2026-12-11 audit).
        if (!result) {
            console.warn(`[restart-all] run=${run.runId} phase=settle a session's outcome has no row in this run; it is not counted (${outcome.outcome})`)
            return
        }
        result.status = outcome.outcome
        result.ms = outcome.ms
        if (outcome.reason !== undefined) result.reason = outcome.reason
        if (outcome.code !== undefined) result.code = outcome.code
        if (outcome.beforeHostPid !== undefined) result.beforeHostPid = outcome.beforeHostPid
        if (outcome.afterHostPid !== undefined) result.afterHostPid = outcome.afterHostPid
        run.done += 1
    }

    getSessionRestartRun(runId: string, namespace: string): RestartRun | null {
        const run = this.restartRuns.get(runId)
        return run && run.namespace === namespace ? run : null
    }

    /**
     * A run this hub no longer keeps in memory but remembers the end of: the run
     * was dropped for its age (`RESTART_RUN_KEEP_MS`), or the hub's process was
     * started again while a page was still polling it. The page is told how it
     * ended — `410 Gone` with the run — rather than `404`, which cannot be told
     * apart from "this id never existed" and set it off retrying a run that had
     * been over for half an hour (2026-12-11 audit, R2-01).
     */
    getExpiredSessionRestartRun(runId: string, namespace: string): RestartRun | null {
        const tomb = this.restartTombstones.get(runId)
        return tomb && tomb.namespace === namespace ? tomb : null
    }

    /** The run of the moment for a namespace: one that is still starting sessions, not one that has been told to stop. */
    currentSessionRestartRun(namespace: string): RestartRun | null {
        const runId = this.restartRunByNamespace.get(namespace)
        const run = runId === undefined ? undefined : this.restartRuns.get(runId)
        return run !== undefined && run.state === 'running' ? run : null
    }

    /**
     * Stops a run from starting anything more: what is in flight is not interrupted. Whether a run that could still be
     * stopped was found.
     *
     * A run that ran out of time is one of them: it starts nothing more either, so what is left for the operator is
     * saying what the receipt should read — "stopped because nobody is waiting for it" rather than "ran out of time" —
     * and taking its slot back from the page's point of view. Its in-flight restarts still are not interrupted, and the
     * slot itself still goes only when the last of them is done (`executeRestartRun`'s `finally`), so a request that
     * comes now is still refused `run_in_progress` — 2026-12-11 audit: the commit message said a timed-out run could be
     * cancelled and the endpoint answered 409 `run_not_running`, which is the one thing the page could not explain.
     */
    cancelSessionRestartRun(runId: string, namespace: string): boolean {
        const run = this.getSessionRestartRun(runId, namespace)
        if (!run || (run.state !== 'running' && run.state !== 'timed_out')) return false
        const wasTimedOut = run.state === 'timed_out'
        run.state = 'cancelled'
        // What it never started is answered for here, not whenever the last restart in flight happens to finish.
        this.settleUnstartedRows(run, 'run_cancelled')
        console.info(`[restart-all] run=${runId} phase=cancel done=${run.done} of ${run.total}${wasTimedOut ? ' (it had already run out of time)' : ''}; what is in flight is not interrupted`)
        return true
    }

    /**
     * Hub start: the sessions a previous process was in the middle of restarting when it went. Its processes came back
     * to it from the runner on their own — a session whose row says it is running again in a process of now is taken as
     * restarted, and one that is not is restarted once more, if the mark is recent (a restart owed from hours ago is not
     * something to do behind the user's back). Either way the mark goes: nothing is owed any more. Never throws — this
     * runs in the constructor, and a hub that will not start because of a stale mark is worse than a mark left behind.
     */
    private async resumeInterruptedRestarts(): Promise<void> {
        try {
            const owed = this.sessionCache.getSessions().filter((session) => session.metadata?.restartPendingAt !== undefined)
            if (owed.length === 0) return
            const notBefore = this.restartConfig.startedAt + this.restartConfig.startGraceMs
            const startedAt = this.restartConfig.now()
            if (startedAt < notBefore) {
                // The sessions' processes are still coming back to the hub: one that is not up yet is not one that failed.
                console.info(`[restart-all] ${owed.length} session(s) a previous hub was restarting: looked at in ${notBefore - startedAt} ms`)
                await new Promise((resolve) => {
                    const timer = setTimeout(resolve, notBefore - this.restartConfig.now())
                    timer.unref?.()
                })
                if (this.stopped) return
            }
            // Read after the wait, not before it: a run started while the hub was waiting has its own idea of which
            // sessions are owed, and the sessions it is in the middle of are not this one's to touch.
            const pending = owed
                .map((session) => this.sessionCache.getSession(session.id) ?? session)
                .filter((session) => session.metadata?.restartPendingAt !== undefined)
            for (const session of pending) {
                const owedAt = session.metadata?.restartPendingAt?.at ?? 0
                // A restart of this session is under way right now: it will clear the mark itself, and a second end of
                // one process is what leaves a session with none.
                if (this.restartInFlight.has(session.id) || this.inFlightDshRecycles.has(session.id)) {
                    console.info(`[restart-all] run=resume-${owedAt} session ${session.id}: a restart is on its way for it; what it was owed is that one's to settle`)
                    continue
                }
                if (this.restartRunByNamespace.has(session.namespace)) {
                    console.info(`[restart-all] run=resume-${owedAt} session ${session.id}: a run is restarting sessions of ${session.namespace}; what it was owed is left to it`)
                    continue
                }
                try {
                    const owedPid = session.metadata?.restartPendingAt?.hostPid
                    const owedBuild = session.metadata?.restartPendingAt?.startedCliMtimeMs
                    const livePid = typeof session.metadata?.hostPid === 'number' ? session.metadata.hostPid : undefined
                    const liveBuild = session.metadata?.startedCliMtimeMs
                    // A process of its own: another number, or — where the row names none — one of the build the restart
                    // was for. A row that names nothing is not evidence of a process that came (2026-12-11 audit).
                    const cameBack = session.active === true
                        && ((livePid !== undefined && (owedPid === undefined || livePid !== owedPid))
                            || (livePid === undefined && owedPid === undefined
                                && typeof liveBuild === 'number' && (owedBuild === undefined || liveBuild !== owedBuild)))
                    if (cameBack) {
                        console.info(`[restart-all] run=resume-${owedAt} session ${session.id}: it came back in a process of its own; nothing is owed`)
                        this.clearRestartPending(session.id, session.namespace)
                        continue
                    }
                    if (this.restartConfig.now() - owedAt < this.restartConfig.interruptedWindowMs) {
                        console.info(`[restart-all] run=resume-${owedAt} session ${session.id}: a restart was owed and did not come off; it is restarted once more`)
                        await this.restartSessionNow(session.id, session.namespace, { includeBusy: true, runId: `resume-${owedAt}` })
                            .then((outcome) => console.info(`[restart-all] run=resume-${owedAt} session ${session.id}: owed restart ${outcome.outcome}${outcome.reason ? ` (${outcome.reason})` : ''}`))
                            .catch((error: unknown) => console.warn(`[restart-all] run=resume-${owedAt} session ${session.id}: owed restart not done (${error instanceof Error ? error.message : String(error)})`))
                        continue
                    }
                    console.info(`[restart-all] run=resume-${owedAt} session ${session.id}: a restart owed since ${owedAt} is too old; it is left as it is`)
                } finally {
                    // Whatever came of it, the mark goes: a session left owing a restart is one every later hub start
                    // ends and opens again for no reason. `restartSessionNow` clears it too when it ran; this is the
                    // path where it returned early or threw before it could.
                    this.clearRestartPending(session.id, session.namespace)
                }
            }
        } catch (error) {
            console.warn(`[restart-all] the restarts a previous hub left owed could not be looked at (${error instanceof Error ? error.message : String(error)})`)
        }
    }

    /**
     * Background low-concurrency rolling recycle: when a runner upgrades,
     * quietly reopen one long-idle outdated DSH session per cooldown window so
     * existing conversations pick up the new wrapper build before the user
     * even sends the next message. Not in the first minute after the hub's
     * start, and never waited on for longer than one sweep may take: what it
     * waits for is bounded on the other side, and a wait that somehow is not
     * must not hold every later sweep back. Whether a session was opened again.
     */
    async sweepIdleDshRecycles(): Promise<boolean> {
        if (this.idleDshRecycleInFlight) return false
        // A run of restarts is doing to the same machines what this would do one by one: they share one runner, and its
        // spawns are not queued anywhere (2026-12-11 audit: restart 2 + wake gate 3 + a job wake + this = the machine
        // starting far more processes than the 29-second budget per session allows, and half a batch failing for it).
        if (this.restartRunByNamespace.size > 0) return false
        const now = this.idleDshRecycleConfig.now()
        if (now < this.idleDshRecycleConfig.notBefore) return false
        if (now - this.lastIdleDshRecycleAt < this.idleDshRecycleConfig.cooldownMs) return false
        this.idleDshRecycleInFlight = true
        try {
            return await this.withinDeadline(
                this.sweepIdleDshRecycleOnce(now),
                // Longer than the one attempt it may make: that one says so itself when its time is up.
                this.idleDshRecycleConfig.sweepTimeoutMs + 5_000,
                'the look at idle dsh sessions of an earlier build'
            )
        } finally {
            this.idleDshRecycleInFlight = false
        }
    }

    private async sweepIdleDshRecycleOnce(now: number): Promise<boolean> {
        const dshSessions = this.sessionCache.getSessions().filter((session) => session.active && session.metadata?.flavor === 'dsh')
        // Live only, the same read the plan and `restartBlockedBy` make (`getPrimaryLiveRunningBySessionIds`): a
        // `running` row whose heartbeat stopped is not work, and a sweep that took it for work froze the session's
        // idle clock for ever — the candidate filter below it reads the same session as idle, so the two halves
        // disagreed and the session stayed on an old build until someone restarted it by hand (2026-12-11 audit, I-3).
        const running = this.store.sessionJobs.getPrimaryLiveRunningBySessionIds(dshSessions.map((session) => session.id))
        const seen = new Set<string>()
        for (const session of dshSessions) {
            seen.add(session.id)
            // A keepalive tells when a session was heard of, not when it last did something: so the sweep keeps its own
            // account of how long a session has had nothing going on, from what it sees on its rounds.
            const busy = session.thinking
                || Object.keys(session.agentState?.requests ?? {}).length > 0
                || session.derivedToolWork === true
                || running.has(session.id)
            if (busy) this.dshIdleSince.delete(session.id)
            else if (!this.dshIdleSince.has(session.id)) this.dshIdleSince.set(session.id, now)
        }
        for (const sessionId of this.dshIdleSince.keys()) {
            if (!seen.has(sessionId)) this.dshIdleSince.delete(sessionId)
        }
        for (const sessionId of this.dshRecycleLookedAt.keys()) {
            if (!seen.has(sessionId)) this.dshRecycleLookedAt.delete(sessionId)
        }
        this.forgetRestartStateOfGoneSessions()
        const candidates = dshSessions
            .filter((session) => {
                if (!this.dshProcessIsIdle(session) || session.derivedToolWork === true) return false
                // Idle for that long by what the row says of itself, and by what the sweep has seen: one round at least.
                if (now - this.lastDshWorkAt(session, now) < this.idleDshRecycleConfig.minIdleMs) return false
                if (this.stops.stopping.has(session.id) || this.inFlightDshRecycles.has(session.id)) return false
                // A restart of this session is under way, or its process is being ended: this is not a second path to it.
                if (this.restartInFlight.has(session.id) || this.endsInFlight.has(session.id)) return false
                // One that did not come back lately waits (see `noteDshRecycleFailure`), and is not looked at again before.
                if ((this.dshRecycleRetryAt.get(session.id) ?? 0) > now) return false
                if (this.historyActionsInFlight.has(session.id) || this.archivedForkPending(session.id, session.namespace) || this.openCodeRewindPending(session.id)) return false
                return true
            })
            .sort((a, b) => this.lastDshWorkAt(a, now) - this.lastDshWorkAt(b, now))
        // One permission index for the round, built when the first candidate asks it: `earlierDshProcess` weighs the
        // same question for every session it is asked about, and a fresh read per session made a round of the sweep
        // O(candidates × sessions) — the same walk the plan had, on the tick (2026-12-11 audit, R2-04).
        const witness = this.permissionWitnessSource()
        for (const session of candidates) {
            // Asking is what costs: the catalog is read, the machine's runner asked, the permission gate weighed. A session
            // whose answer cannot have changed — same build installed, same key for it — is not asked again for a minute.
            const look = this.dshRecycleLookKey(session)
            const looked = this.dshRecycleLookedAt.get(session.id)
            if (looked && looked.key === look && now - looked.at < IDLE_DSH_RECYCLE_LOOK_MS) continue
            const eligible = await this.earlierDshProcess(session.id, witness())
            this.dshRecycleLookedAt.set(session.id, { key: look, at: now })
            if (!eligible) continue
            this.lastIdleDshRecycleAt = this.idleDshRecycleConfig.now()
            const again = this.reopenEarlierDshProcess(session, undefined, witness)
            return await this.withinDeadline(
                again,
                this.idleDshRecycleConfig.sweepTimeoutMs,
                `opening dsh session ${session.id} again on the installed build`
                // Nothing is unregistered here: the work goes on, and a message, a pick or another restart that comes
                // now must join it rather than start a second end of the same process (2026-12-11 audit: dropping the
                // registration let a second path end a process this one was still working on).
            )
        }
        return false
    }

    /**
     * The per-session state of restarts and recycles, dropped for the sessions
     * that are gone. A hub runs for weeks and every session ever restarted left
     * an entry behind: four maps that only ever grew — the same cleanup
     * `dshIdleSince` and `dshRecycleLookedAt` already get (2026-12-11 audit).
     */
    private forgetRestartStateOfGoneSessions(): void {
        const known = new Set(this.sessionCache.getSessions().map((session) => session.id))
        for (const map of [this.lastRestartAt, this.dshRecycleAttempts, this.dshRecycleRetryAt, this.dshProcessesReplaced, this.endedProcesses]) {
            for (const sessionId of map.keys()) {
                if (!known.has(sessionId)) map.delete(sessionId)
            }
        }
    }

    /**
     * `forgetRestartStateOfGoneSessions` from a path that runs whether or not
     * the sweep does (the inactivity tick, and every run of restarts). The one
     * caller it had was inside the sweep, so a hub started with
     * `HAPI_DSH_IDLE_RECYCLE=off` — or one whose sweep stood back for a run for
     * long enough — never dropped anything (2026-12-11 audit, R-14).
     *
     * The runs a page no longer asks about are pruned here too
     * (`pruneRestartRuns`), for the same reason and on the same five-second
     * tick: a hub that runs for days between two presses of the button used to
     * keep every run of the interval in the table until the next one started
     * (2026-12-11 audit, R2-05).
     */
    private forgetRestartStateFromTick(): void {
        // An engine built without its constructor (a test that seeds what the tick reaches for) has none of this.
        if (this.lastRestartAt === undefined || this.sessionCache === undefined) return
        this.forgetRestartStateOfGoneSessions()
        this.pruneRestartRuns(this.restartConfig?.now() ?? Date.now())
    }

    /**
     * What the sweep's answer about a session hangs on: the build the machine's runner starts (and the one installed), and
     * the session's own key for it (see `targetDshRecycleKey`). Change any of them and the session is looked at again at once.
     */
    private dshRecycleLookKey(session: Session): string {
        const machine = this.getMachineByNamespace(session.metadata!.machineId!, session.namespace)
        const runnerMtime = machine?.metadata?.startedCliMtimeMs ?? null
        const installedMtime = machine?.metadata?.installedCliMtimeMs ?? null
        return `${String(runnerMtime)}|${String(installedMtime)}|${this.targetDshRecycleKey(session)}`
    }

    /** When a dsh session last did something, as far as the sweep can tell: the later of what its row says and of when it was first seen with nothing going on. */
    private lastDshWorkAt(session: Session, now: number): number {
        return Math.max(session.updatedAt || 0, this.dshIdleSince.get(session.id) ?? now)
    }

    /**
     * What `work` came to; false when it is not done within `timeoutMs` — said
     * (`what` names it), and what is left of it is not waited for any more.
     */
    private async withinDeadline(work: Promise<boolean>, timeoutMs: number, what: string, onTimeout?: () => void): Promise<boolean> {
        let timer: ReturnType<typeof setTimeout> | undefined
        const timedOut = new Promise<false>((resolve) => {
            timer = setTimeout(() => {
                console.warn(`[dsh-recycle] ${what} is not done after ${timeoutMs} ms; it is not waited for any longer`)
                onTimeout?.()
                resolve(false)
            }, timeoutMs)
        })
        try {
            return await Promise.race([
                work.catch((error) => {
                    // Said: a sweep that throws would otherwise stop the recycle for the rest of the hub's run with no trace.
                    console.warn(`[dsh-recycle] ${what} failed (${error instanceof Error ? error.message : String(error)})`)
                    return false
                }),
                timedOut,
            ])
        } finally {
            if (timer !== undefined) clearTimeout(timer)
        }
    }

    /** One more Abort, and a moment for the agent to show that it stopped. */
    private async abortOnceMore(sessionId: string): Promise<boolean> {
        // Same as for any Abort: a prompt queued before is parked, so the grace that would keep
        // the session shown as running after an idle report is not wanted here.
        this.sessionCache.clearQueuedThinkingGrace(sessionId)
        const stopped = (): boolean => {
            const session = this.sessionCache.getSession(sessionId)
            return session != null && !session.thinking
        }
        const until = Date.now() + this.forceStopWaits.abortGraceMs
        const attempt: Promise<'answered' | 'nobody-there' | 'unanswered'> = this.rpcGateway
            .abortSession(sessionId, FORCE_STOP_ABORT_TIMEOUT_MS)
            .then(
                () => 'answered',
                (error: unknown) => error instanceof RpcTargetMissingError ? 'nobody-there' : 'unanswered'
            )
        const answer = await Promise.race([attempt, this.waitUntil(stopped, until)])
        // Nobody there to take it: ending the process is the only way left.
        if (answer !== 'nobody-there') await this.waitUntil(stopped, until)
        return stopped()
    }

    /** Resolves as soon as `done` holds, or when `until` has passed (null then). */
    private async waitUntil(done: () => boolean, until: number): Promise<true | null> {
        while (!done()) {
            if (Date.now() >= until) return null
            await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS))
        }
        return true
    }

    /**
     * Have the runner end the session's process, and say how far it got:
     *
     * - `stopped` / `already_gone` — the runner confirmed the process is gone.
     * - `refused` — the runner was never asked: this is a process the hub does
     *   not end on its own (a terminal's, a wrapper that serves several
     *   sessions). Nobody may fall back to ending it by its number either: that
     *   is the same process, and the guards above exist because ending it is
     *   wrong, not because the RPC might fail (2026-12-11 audit, P0).
     * - `unknown` — the runner was asked and did not confirm the process is
     *   gone. Only here is a second question by process number worth asking.
     * - `error` — the runner could not be asked at all.
     */
    private async endSessionProcess(
        sessionId: string,
        namespace: string,
        meta: NonNullable<Session['metadata']>,
        state: ForceStopUnderWay
    ): Promise<EndAttempt> {
        const machineId = meta.codexResumePending?.machineId ?? meta.machineId
        const startedByRunner = Boolean(meta.codexResumePending) || meta.startedBy === 'runner' || meta.startedFromRunner === true
        // A wrapper that serves several sessions at once is not one session's to end.
        if (!machineId || !startedByRunner || meta.capabilities?.concurrentClients === true) return 'refused'
        // Which Runner started the session is the CLI's word: the metadata is its own to write.
        // Only a Runner of the session's own namespace is asked to end anything.
        if (!this.getMachineByNamespace(machineId, namespace)) return 'refused'

        const askedAt = Date.now()
        state.askedAt = askedAt
        // The CLI may archive itself on the way out. That is undone when it shows.
        this.scheduleArchiveUndo(sessionId, askedAt)
        const timeLeft = (): number => Math.max(1_000, askedAt + FORCE_STOP_STOP_TIMEOUT_MS - Date.now())
        let status: Awaited<ReturnType<RpcGateway['stopRunnerSession']>>
        try {
            // Sent only to a Runner socket of that namespace: which socket answers to the machine's
            // name is registered by the socket itself.
            status = await this.rpcGateway.stopRunnerSession(machineId, sessionId, { timeoutMs: timeLeft(), namespace })
            state.lastStatus = status
            // The runner may not know the session, and still know the process the hub has on record.
            // With its start marker the runner ends that process; without one it only says whether it is gone.
            if (status === 'unknown' && typeof meta.hostPid === 'number' && meta.hostPid > 0) {
                state.askedByPid = true
                status = await this.rpcGateway.stopRunnerSession(machineId, `PID-${meta.hostPid}`, {
                    timeoutMs: timeLeft(),
                    namespace,
                    ...(meta.hostStartMarker ? { processStartMarker: meta.hostStartMarker } : {})
                })
                state.lastStatus = status
            }
        } catch (error) {
            console.warn('[force-stop] the runner could not be asked to end the session', {
                sessionId,
                machineId,
                error: error instanceof Error ? error.message : error
            })
            return 'error'
        }
        if (status === 'stopped' || status === 'already_gone') return status
        return 'unknown'
    }

    /**
     * The runner confirmed the process is gone. Whether or not the CLI
     * reported the end of its session on its way out, the session is over on
     * the hub's side too, and it stays in the list.
     */
    /** Whether the session was settled, and whether its CLI's socket left with the process (see `endEarlierDshProcess` for what a socket still there means). */
    private async settleEndedProcess(sessionId: string, state: ForceStopUnderWay): Promise<boolean> {
        const socketLeft = await this.waitForCliSocketToLeave(sessionId)
        if (!socketLeft && !state.resumed) {
            console.warn('[force-stop] the CLI\'s socket did not leave with its process', { sessionId })
        }
        // A breath for what was in flight on the hub's own side of that socket.
        await this.waitUntil(() => false, Date.now() + this.forceStopWaits.settleMs)
        if (state.resumed) return socketLeft
        await this.undoCliArchive(sessionId, state.askedAt)
        // The CLI's own report ran the full end of the session already; a process
        // killed outright (or one whose report was lost) left it to the hub.
        if (!state.reportedEnd) this.handleSessionEnd({ sid: sessionId, time: Date.now(), reason: 'terminated' })
        return socketLeft
    }

    /** Whether the CLI's socket left the session's room within the wait. */
    private async waitForCliSocketToLeave(sessionId: string): Promise<boolean> {
        return await this.waitUntil(
            () => !this.messageService.hasCliSocket(sessionId),
            Date.now() + this.forceStopWaits.socketLeaveMs
        ) !== null
    }

    /**
     * A CLI that exits marks its session archived. One the hub ended because
     * the user asked to stop leaves a session that is to be used again, so an
     * archive written since `notBefore` is taken back.
     */
    private async undoCliArchive(sessionId: string, notBefore: number): Promise<void> {
        const session = this.sessionCache.getSession(sessionId) ?? this.sessionCache.refreshSession(sessionId)
        const metadata = session?.metadata
        if (!metadata || metadata.lifecycleState !== 'archived' || metadata.archivedBy !== 'cli') return
        if (typeof metadata.lifecycleStateSince === 'number' && metadata.lifecycleStateSince < notBefore) return
        try {
            await this.sessionCache.clearSessionArchiveMetadata(sessionId)
        } catch (error) {
            console.warn('[force-stop] could not take back the archive the CLI wrote', {
                sessionId,
                error: error instanceof Error ? error.message : error
            })
        }
    }

    /** The archive may land after the first look: look again a few times, unless the session is back by then. */
    private scheduleArchiveUndo(sessionId: string, askedAt: number): void {
        const delays = FORCE_STOP_UNARCHIVE_RECHECK_MS
        this.stops.undoCliArchiveUntil.set(sessionId, askedAt + delays[delays.length - 1])
        delays.forEach((delay, index) => {
            const timer = setTimeout(() => {
                if (!this.stops.undoCliArchiveUntil.has(sessionId)) return
                if (index === delays.length - 1) this.stops.undoCliArchiveUntil.delete(sessionId)
                void this.undoCliArchive(sessionId, askedAt)
            }, delay)
            timer.unref?.()
        })
    }

    /** Pause the session's scheduled tasks that have a prompt still waiting: the pause takes the prompt back. */
    private async pauseTasksWithWaitingPrompts(sessionId: string): Promise<number> {
        let paused = 0
        for (const task of this.store.sessionTasks.list(sessionId)) {
            if (task.pendingLocalId === null || task.state === 'paused') continue
            const result = await this.updateSessionTask(sessionId, task.id, { paused: true })
            if (result.type === 'updated' && result.task.state === 'paused') paused += 1
        }
        return paused
    }

    /**
     * The process is gone, so nothing holds a copy of a task's prompt any
     * more: one still in the queue was never taken, and is cancelled here. (The
     * pause asked the CLI to drop it, which a CLI that could not be asked
     * left undone.)
     */
    private async cancelTaskPromptsLeftQueued(sessionId: string): Promise<void> {
        for (const task of this.store.sessionTasks.list(sessionId)) {
            const localId = task.pendingLocalId
            if (localId === null) continue
            const promptSessionId = this.store.resolveMessageTarget(sessionId) ?? sessionId
            const outcome = await this.cancelWaitingPrompt(promptSessionId, localId)
            if (outcome.type !== 'cancelled') continue
            this.store.sessionTasks.markRunCancelled(sessionId, localId)
            // The prompt was never sent, as far as the task counts: a resumed task sends it again.
            if (this.store.sessionTasks.unsentPending(task.id, localId, Date.now())) {
                this.sessionTaskRunner.forgetPrompt(localId)
            }
        }
    }

    /**
     * The session reported the turn that could not be stopped as still
     * running: one more Abort goes out now, before anything queued is replayed.
     */
    private abortBeforeQueueReplay(sessionId: string, armedAt: number): void {
        this.disarmPendingAbort(sessionId)
        const inFlight = Symbol(sessionId)
        this.stops.abortBeforeReplay.set(sessionId, inFlight)
        void this.rpcGateway.abortSession(sessionId, FORCE_STOP_ABORT_TIMEOUT_MS)
            .then(
                () => undefined,
                (error: unknown) => {
                    // Its socket left before the Abort was taken: the stop stays armed for the next time.
                    if (error instanceof RpcTargetMissingError && error.code === 'socket-disconnected') {
                        this.armPendingAbort(sessionId, armedAt)
                    }
                }
            )
            .finally(() => {
                if (this.stops.abortBeforeReplay.get(sessionId) === inFlight) this.stops.abortBeforeReplay.delete(sessionId)
            })
    }

    /** When the session's stop was armed, or null when none is or its time has passed. */
    private armedAbortAt(sessionId: string): number | null {
        const armedAt = this.stops.pendingAbortArmedAt.get(sessionId)
        if (armedAt === undefined) return null
        return Date.now() - armedAt < PENDING_ABORT_TTL_MS ? armedAt : null
    }

    /** Keep a stop the hub could only record: it is sent when the session next reports running, within `PENDING_ABORT_TTL_MS`. */
    private armPendingAbort(sessionId: string, armedAt: number = Date.now()): void {
        const timeLeft = PENDING_ABORT_TTL_MS - (Date.now() - armedAt)
        if (timeLeft <= 0) {
            this.disarmPendingAbort(sessionId)
            return
        }
        this.clearPendingAbortTimer(sessionId)
        this.stops.pendingAbortArmedAt.set(sessionId, armedAt)
        const timer = setTimeout(() => this.disarmPendingAbort(sessionId), timeLeft)
        timer.unref?.()
        this.stops.pendingAbortTimers.set(sessionId, timer)
    }

    private disarmPendingAbort(sessionId: string): void {
        this.stops.pendingAbortArmedAt.delete(sessionId)
        this.clearPendingAbortTimer(sessionId)
    }

    private clearPendingAbortTimer(sessionId: string): void {
        const timer = this.stops.pendingAbortTimers.get(sessionId)
        if (timer) clearTimeout(timer)
        this.stops.pendingAbortTimers.delete(sessionId)
    }

    /** Hold the tasks of an offline session whose prompt is waiting: a waiting prompt wakes an offline session. Let go when the session is back. */
    private holdTasksUntilOnline(sessionId: string): void {
        for (const task of this.store.sessionTasks.list(sessionId)) {
            if (task.pendingLocalId === null || this.stops.offlineTaskHolds.has(task.id)) continue
            this.sessionTaskRunner.hold(task.id)
            this.stops.offlineTaskHolds.set(task.id, sessionId)
        }
    }

    private releaseOfflineTaskHolds(sessionId: string): void {
        if (this.stops.offlineTaskHolds.size === 0) return
        for (const [taskId, heldFor] of this.stops.offlineTaskHolds) {
            if (heldFor !== sessionId) continue
            this.sessionTaskRunner.release(taskId)
            this.stops.offlineTaskHolds.delete(taskId)
        }
    }

    private assertConversationHistoryIdle(session: Session, allowRunningHistoricalFork = false, requireActive = true): void {
        if (this.openCodeRewindPending(session.id)) throw new Error('OpenCode rewind requires reconciliation')
        if (requireActive && !session.active) {
            throw new Error('Session must be active')
        }
        if (session.active && session.agentState?.controlledByUser === true && !session.metadata?.capabilities?.concurrentClients) {
            throw new Error('Conversation history actions require a remote session')
        }
        if (session.thinking && !allowRunningHistoricalFork) {
            throw new Error('Session is busy')
        }
        if (session.metadata?.conversationHistoryDiverged === true) {
            throw new Error('Conversation history is diverged; refuse further fork/rewind')
        }
        const queued = this.store.messages.getUninvokedLocalMessages(session.id)
        if (queued.length > 0) {
            throw new Error('Session has queued messages')
        }
        // A pending Claude rewind means the hub transcript and the native
        // boundary are mid-handoff: the hub truncated at RPC success and the
        // CLI is re-arming the native boundary. Forking or rewinding here
        // would copy rows the native side already dropped (the #1673 class of
        // drift), so history actions wait for the next prompt to settle it.
        if (session.metadata?.claudeRewind) {
            throw new Error('A Claude rewind is pending; send a message to settle it first')
        }
    }

    /** Stale localIds must fail before native fork/rewind mutates agent history. */
    private assertInvokedHistoryBoundary(sessionId: string, messageLocalId: string): void {
        const boundary = this.store.messages.getAllMessages(sessionId).find(
            (message) => message.localId === messageLocalId && message.invokedAt != null
        )
        if (!boundary) {
            throw new Error('History boundary message not found or not yet invoked')
        }
    }

    /**
     * Claude `--fork-session` materializes only after the child process starts.
     * Poll until the child metadata has a native id distinct from the source.
     */
    private async waitForClaudeForkBound(
        childId: string,
        sourceNativeSessionId: string,
        timeoutMs: number = 60_000
    ): Promise<boolean> {
        const startedAt = Date.now()
        while (Date.now() - startedAt < timeoutMs) {
            this.sessionCache.refreshSession(childId)
            const child = this.sessionCache.getSession(childId)
            const boundId = child?.metadata?.claudeSessionId
            if (
                typeof boundId === 'string'
                && boundId.length > 0
                && boundId !== sourceNativeSessionId
            ) {
                return true
            }
            // Give the runner a few seconds to come up before treating inactivity as failure.
            if (child && !child.active && Date.now() - startedAt > 5_000) {
                return false
            }
            await new Promise((resolve) => setTimeout(resolve, 250))
        }
        return false
    }

    private restoreForkSummaryMetadata(
        childId: string,
        namespace: string,
        summary: NonNullable<Session['metadata']>['summary']
    ): void {
        if (!summary) return
        for (let retry = 0; retry < 5; retry++) {
            const current = this.sessionCache.refreshSession(childId)
            if (!current?.metadata) return
            if (current.metadata.name?.trim()) return
            const updated = this.store.sessions.updateSessionMetadata(
                childId,
                { ...current.metadata, summary },
                current.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (updated.result === 'success') { this.sessionCache.refreshSession(childId); return }
            if (updated.result === 'error') return
        }
    }

    /**
     * A native fork may be created before its runner child has loaded it. Wait
     * for the exact persisted native id; Pi additionally requires its
     * validated `session-ready` event before the fork is visible to callers.
     */
    private async waitForExactNativeForkBound(
        childId: string,
        expectedNativeSessionId: string,
        metadataKey: 'grokSessionId' | 'piSessionId' | 'opencodeSessionId' | 'codexSessionId' | 'dshSessionId',
        requireSessionReady: boolean,
        timeoutMs: number = 60_000
    ): Promise<boolean> {
        const startedAt = Date.now()
        while (Date.now() - startedAt < timeoutMs) {
            this.sessionCache.refreshSession(childId)
            const child = this.sessionCache.getSession(childId)
            const boundId = child?.metadata?.[metadataKey]
            if (typeof boundId === 'string' && boundId.length > 0) {
                if (boundId !== expectedNativeSessionId) return false
                if (!requireSessionReady || this.sessionReadyIds.has(childId)) return true
            }
            if (child && !child.active && Date.now() - startedAt > 5_000) {
                return false
            }
            await new Promise((resolve) => setTimeout(resolve, 250))
        }
        return false
    }

    /** Drop history locators that no longer have a corresponding message row. */
    private scrubHistoryLocators(sessionId: string, namespace: string): void {
        const remainingLocalIds = new Set(
            this.store.messages.getAllMessages(sessionId)
                .flatMap((message) => (message.localId ? [message.localId] : []))
        )
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const session = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!session?.metadata) return

            const nextMetadata: Record<string, unknown> = { ...session.metadata }
            let changed = false

            const points = session.metadata.conversationHistoryPoints
            if (points) {
                const nextPoints = Object.fromEntries(
                    Object.entries(points).filter(([localId]) => remainingLocalIds.has(localId))
                )
                if (Object.keys(nextPoints).length !== Object.keys(points).length) {
                    changed = true
                    if (Object.keys(nextPoints).length > 0) {
                        nextMetadata.conversationHistoryPoints = nextPoints
                    } else {
                        delete nextMetadata.conversationHistoryPoints
                    }
                }
            }

            const indexes = session.metadata.conversationHistoryIndexes
            if (indexes) {
                const nextIndexes = Object.fromEntries(
                    Object.entries(indexes).filter(([localId]) => remainingLocalIds.has(localId))
                )
                if (Object.keys(nextIndexes).length !== Object.keys(indexes).length) {
                    changed = true
                    if (Object.keys(nextIndexes).length > 0) {
                        nextMetadata.conversationHistoryIndexes = nextIndexes
                    } else {
                        delete nextMetadata.conversationHistoryIndexes
                    }
                }
            }

            const turns = session.metadata.conversationHistoryTurns
            if (turns) {
                const nextTurns = Object.fromEntries(
                    Object.entries(turns).filter(([localId]) => remainingLocalIds.has(localId))
                )
                if (Object.keys(nextTurns).length !== Object.keys(turns).length) {
                    changed = true
                    if (Object.keys(nextTurns).length > 0) {
                        nextMetadata.conversationHistoryTurns = nextTurns
                    } else {
                        delete nextMetadata.conversationHistoryTurns
                    }
                }
            }

            const entryIds = session.metadata.conversationHistoryEntryIds
            if (entryIds) {
                const nextEntryIds = Object.fromEntries(
                    Object.entries(entryIds).filter(([localId]) => remainingLocalIds.has(localId))
                )
                if (Object.keys(nextEntryIds).length !== Object.keys(entryIds).length) {
                    changed = true
                    if (Object.keys(nextEntryIds).length > 0) {
                        nextMetadata.conversationHistoryEntryIds = nextEntryIds
                    } else {
                        delete nextMetadata.conversationHistoryEntryIds
                    }
                }
            }

            if (!changed) return

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                nextMetadata,
                session.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return
            }
            if (result.result !== 'version-mismatch') return
            this.sessionCache.refreshSession(sessionId)
        }
    }

    private completeOpencodeForkValidation(sessionId: string, namespace: string): void {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const session = this.sessionCache.refreshSession(sessionId)
            if (!session?.metadata || session.namespace !== namespace) throw new Error('OpenCode fork child disappeared')
            if (!session.metadata.opencodeForkPending) return
            const result = this.store.sessions.updateSessionMetadata(sessionId,
                { ...session.metadata, opencodeForkPending: undefined }, session.metadataVersion, namespace, { touchUpdatedAt: false })
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return
            }
            if (result.result !== 'version-mismatch') break
        }
        throw new Error('OpenCode fork child validation could not be committed')
    }

    private markConversationHistoryDiverged(sessionId: string, namespace: string): void {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const session = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!session?.metadata) return
            if (session.metadata.conversationHistoryDiverged === true) return

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                { ...session.metadata, conversationHistoryDiverged: true },
                session.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return
            }
            if (result.result !== 'version-mismatch') return
            this.sessionCache.refreshSession(sessionId)
        }
    }

    private archivedForkPending(sessionId: string, namespace?: string): boolean {
        const session = namespace ? this.sessionCache.getSessionByNamespace(sessionId, namespace) : this.sessionCache.getSession(sessionId)
        if (!session) return false
        if (session.metadata?.codexArchivedFork) return true
        const parent = session.metadata?.forkedFrom
            ? this.sessionCache.getSessionByNamespace(session.metadata.forkedFrom, session.namespace) : undefined
        return parent?.metadata?.codexArchivedFork?.childSessionId === sessionId
    }

    private isPtySession(sessionId: string, namespace: string): boolean {
        const session = this.sessionCache.getSessionByNamespace(sessionId, namespace)
        return (session?.agentState as { startingMode?: string } | null)?.startingMode === 'pty'
    }

    private writeCodexResumePending(sessionId: string, namespace: string,
        pending: NonNullable<Session['metadata']>['codexResumePending']): void {
        for (let retry = 0; retry < 5; retry++) {
            const current = this.sessionCache.refreshSession(sessionId)
            if (!current?.metadata || current.namespace !== namespace) throw new Error('Codex resume source changed')
            const result = this.store.sessions.updateSessionMetadata(sessionId,
                { ...current.metadata, codexResumePending: pending ?? null }, current.metadataVersion, namespace, { touchUpdatedAt: false })
            if (result.result === 'success') { this.sessionCache.refreshSession(sessionId); return }
            if (result.result === 'error') break
        }
        throw new Error('Failed to persist Codex resume state')
    }

    private async reconcileCodexResume(session: Session): Promise<boolean> {
        const pending = session.metadata?.codexResumePending
        if (!pending) return true
        if (session.active && this.sessionReadyIds.has(session.id) && session.metadata?.codexSessionId === pending.nativeSessionId) {
            this.writeCodexResumePending(session.id, session.namespace, undefined)
            return true
        }
        const stopped = await this.rpcGateway.stopRunnerSession(pending.machineId, session.id)
        if (stopped !== 'stopped' && stopped !== 'already_gone') return false
        if (this.sessionCache.getSession(session.id)?.active) this.handleSessionEnd({ sid: session.id, time: Date.now(), reason: 'error' })
        this.writeCodexResumePending(session.id, session.namespace, undefined)
        return true
    }

    private setArchivedForkAttempt(sessionId: string, namespace: string,
        attempt: NonNullable<Session['metadata']>['codexArchivedFork'], allowActiveClear = false): Session {
        for (let retry = 0; retry < 5; retry++) {
            const source = this.sessionCache.refreshSession(sessionId)
            if (!source || source.namespace !== namespace || (source.active && !(allowActiveClear && !attempt)) || !source.metadata) throw new Error('Archived source changed during fork')
            const result = this.store.sessions.updateSessionMetadata(sessionId,
                { ...source.metadata, codexArchivedFork: attempt ?? null }, source.metadataVersion, namespace, { touchUpdatedAt: false })
            if (result.result === 'success') return this.sessionCache.refreshSession(sessionId)!
            if (result.result === 'error') break
        }
        throw new Error('Failed to persist archived fork reservation')
    }

    private async forkArchivedCodexSession(source: Session, namespace: string, messageLocalId?: string): Promise<
        { type: 'success'; sessionId: string } | { type: 'error'; message: string }
    > {
        try {
            const metadata = source.metadata!
            const { machineId, codexSessionId, path } = this.assertArchivedForkEligible(source, namespace, messageLocalId)
            let attempt = metadata.codexArchivedFork
            if (attempt && attempt.boundaryLocalId !== messageLocalId) throw new Error('A previous archived fork is pending at another boundary; retry that fork first')
            const turnId = attempt ? attempt.boundaryTurnId : messageLocalId ? metadata.conversationHistoryTurns?.[messageLocalId] : undefined
            if (messageLocalId) {
                if (!attempt) this.assertInvokedHistoryBoundary(source.id, messageLocalId)
                if (!turnId) throw new Error('No native history point for this message')
            }
            if (!attempt) {
                attempt = { operationId: randomUUID(), childSessionId: randomUUID(),
                    ...(messageLocalId ? { boundaryLocalId: messageLocalId, boundaryTurnId: turnId! } : {}) }
                this.setArchivedForkAttempt(source.id, namespace, attempt)
            }
            const childId = attempt.childSessionId
            let child = this.sessionCache.refreshSession(childId)
            if (child?.active) {
                if (!attempt.nativeSessionId || child.metadata?.codexSessionId !== attempt.nativeSessionId
                    || child.namespace !== namespace || child.metadata?.forkedFrom !== source.id) throw new Error('Archived fork child binding is unconfirmed')
                if (!await this.waitForExactNativeForkBound(childId, attempt.nativeSessionId, 'codexSessionId', true, 90_000)
                    || !this.sessionCache.getSession(childId)?.active) throw new Error('Archived fork child native startup is not confirmed')
                this.setArchivedForkAttempt(source.id, namespace, undefined)
                return { type: 'success', sessionId: childId }
            }
            if (!child) {
                child = this.sessionCache.getOrCreateSession(`archived-fork:${attempt.operationId}`, {
                    path: path, host: metadata.host, machineId: machineId, flavor: 'codex',
                    forkedFrom: source.id, startedBy: 'runner',
                    summary: buildForkSessionSummary(metadata)
                }, null, namespace, source.model ?? undefined, source.effort ?? undefined, source.modelReasoningEffort ?? undefined, childId)
            } else if (child.namespace !== namespace || child.metadata?.forkedFrom !== source.id) throw new Error('Invalid archived fork reservation')
            if (attempt.spawnAttempted) {
                const stopped = await this.rpcGateway.stopRunnerSession(machineId, childId)
                if (stopped !== 'stopped' && stopped !== 'already_gone') throw new Error('Previous fork launcher outcome is unconfirmed; retry after cleanup')
            }
            if (!attempt.nativeSessionId) {
                const result = await this.rpcGateway.forkArchivedCodex(machineId, {
                    operationId: attempt.operationId, sourceSessionId: source.id,
                    sourceThreadId: codexSessionId, directory: path,
                    ...(messageLocalId ? { boundary: { localId: messageLocalId, turnId: turnId! } } : {})
                })
                if ('error' in result) {
                    if (result.rollbackSafe) {
                        this.setArchivedForkAttempt(source.id, namespace, undefined, true)
                        await this.sessionCache.deleteSession(childId)
                    }
                    throw new Error(result.error)
                }
                if (result.nativeSessionId === codexSessionId) throw new Error('Native fork reused the source identity')
                attempt = { ...attempt, nativeSessionId: result.nativeSessionId }
                this.setArchivedForkAttempt(source.id, namespace, attempt)
            }
            child = this.sessionCache.refreshSession(childId)!
            const updated = this.store.sessions.updateSessionMetadata(childId,
                { ...child.metadata!, codexSessionId: attempt.nativeSessionId }, child.metadataVersion, namespace, { touchUpdatedAt: false })
            if (updated.result !== 'success') throw new Error('Failed to bind native fork to its child')
            this.sessionCache.refreshSession(childId)
            attempt = { ...attempt, spawnAttempted: true }
            this.setArchivedForkAttempt(source.id, namespace, attempt)
            const spawn = await this.rpcGateway.spawnSession(machineId, path, 'codex',
                source.model ?? undefined, source.modelReasoningEffort ?? undefined, undefined, 'simple', undefined,
                attempt.nativeSessionId, source.effort ?? undefined, source.permissionMode, source.serviceTier ?? undefined,
                childId, source.collaborationMode)
            if (spawn.type === 'success' && spawn.sessionId !== childId) throw new Error('Fork launcher returned a different session')
            if (spawn.type === 'error' && spawn.childStarted === false) throw new Error(spawn.message)
            // A slow Runner can confirm its already-created child after the
            // spawn RPC deadline. Observe the reserved binding; never spawn a
            // second engine just because that acknowledgement was delayed.
            const deadline = Date.now() + 90_000
            let bound = false
            do {
                const ready = this.sessionCache.refreshSession(childId)
                if (!ready || ready.metadata?.codexSessionId !== attempt.nativeSessionId) throw new Error('Fork child native binding changed')
                bound = ready.active && this.sessionReadyIds.has(childId)
                if (!bound) await new Promise(resolve => setTimeout(resolve, 250))
            } while (!bound && Date.now() < deadline)
            if (!bound) throw new Error(spawn.type === 'error' ? spawn.message : 'Archived fork child did not become ready')
            this.setArchivedForkAttempt(source.id, namespace, undefined)
            return { type: 'success', sessionId: childId }
        } catch (error) {
            return { type: 'error', message: `${error instanceof Error ? error.message : String(error)}. The source was not reopened; retry the same fork to reconcile a pending operation.` }
        }
    }

    async branchConversation(
        sessionId: string,
        namespace: string,
        request: BranchConversationRequest
    ): Promise<({ type: 'success' } & BranchConversationResponse) | { type: 'error'; message: string }> {
        if (this.historyActionsInFlight.has(sessionId)) {
            return { type: 'error', message: 'Conversation history action already in progress' }
        }
        this.historyActionsInFlight.add(sessionId)
        try {
            const access = this.resolveSessionAccess(sessionId, namespace)
            if (!access.ok) throw new Error('Session not found or access denied')
            const source = access.session
            const childId = branchSessionId(namespace, sessionId, request.requestId)
            const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex')
            const existing = this.getSessionByNamespace(childId, namespace)
            if (existing) {
                if (existing.metadata?.conversationBranch?.requestFingerprint !== fingerprint) {
                    throw new Error('Branch request id was already used with different options')
                }
                return { type: 'success', sessionId: childId,
                    ...(existing.metadata.conversationBranch.state !== 'started'
                        ? { warning: 'Launch outcome is uncertain. Inspect this child before starting another branch.' } : {}) }
            }
            this.assertConversationHistoryIdle(source, false, false)
            if (!['claude', 'codex'].includes(source.metadata?.flavor ?? 'claude')) {
                throw new Error('Portable branches currently support Claude Code and Codex source sessions')
            }
            const machineId = source.metadata?.machineId
            const directory = source.metadata?.path
            const machine = machineId ? this.getMachineByNamespace(machineId, namespace) : undefined
            if (!machineId || !directory || !machine?.active) throw new Error('Source machine must be online')
            if (request.model) {
                const catalog = request.agent === 'claude'
                    ? await this.listClaudeModelsForMachine(machineId)
                    : await this.listCodexModelsForMachine(machineId)
                const models = 'availableModels' in catalog
                    ? catalog.availableModels?.map(model => model.value)
                    : 'models' in catalog ? catalog.models?.map(model => model.id) : []
                if (!catalog.success || !models?.includes(request.model)) throw new Error('Selected model is not available on the source machine')
            }
            // Catalog discovery is asynchronous; reject if a new turn began meanwhile.
            const latestSource = this.getSessionByNamespace(sessionId, namespace)
            if (!latestSource) throw new Error('Source session no longer exists')
            this.assertConversationHistoryIdle(latestSource, false, false)
            if (latestSource.metadata?.machineId !== machineId || latestSource.metadata?.path !== directory) {
                throw new Error('Source location changed; reopen the branch dialog')
            }
            // Freeze the invoked prefix before any asynchronous spawn work. Pending
            // inputs and subsequent source events can never enter this reference.
            const reference = buildBranchPrompt(this.store.messages.getAllMessages(sessionId), request)
            const branch = {
                sourceSessionId: sessionId, messageLocalId: request.messageLocalId, messageId: request.messageId,
                boundary: request.boundary, mode: 'visible-text' as const,
                requestFingerprint: fingerprint, state: 'launching' as const,
                createdAt: Date.now(), messageCount: reference.messageCount, workspace: request.workspace
            }
            this.sessionCache.getOrCreateSession(`machine-spawn:${childId}`, {
                path: directory, host: source.metadata?.host ?? 'unknown', machineId,
                flavor: request.agent, startedBy: 'runner', startedFromRunner: true,
                forkedFrom: sessionId, conversationBranch: branch,
                summary: { text: `Branch: ${source.metadata?.name ?? source.metadata?.summary?.text ?? 'Conversation'}`, updatedAt: Date.now() }
            }, null, namespace, request.model, undefined, undefined, childId)
            // Persist before dispatch so a lost RPC response never loses the
            // reference/instruction. A mature scheduled row is redelivered until
            // CLI acknowledgement, including after hub restart. A retry returns
            // this same child without spawning.
            const localId = `branch-${request.requestId}`
            const scheduledAt = Date.now()
            this.store.messages.addMessage(childId, {
                role: 'user', content: { type: 'text', text: reference.text },
                meta: { sentFrom: 'webapp', deliveryMode: 'queue' }
            }, localId, scheduledAt)
            let warning: string | undefined
            try {
                const spawn = await this.rpcGateway.spawnSession(
                    machineId, directory, request.agent, request.model,
                    undefined, undefined, request.workspace === 'worktree' ? 'worktree' : 'simple',
                    request.worktreeName, undefined, undefined, undefined, undefined,
                    undefined, undefined, undefined, 'remote', undefined, childId
                )
                if (spawn.type !== 'success') {
                    if (spawn.childStarted === false) {
                        await this.deleteSession(childId)
                        return { type: 'error', message: spawn.message }
                    }
                    throw new Error(spawn.message)
                }
                if (spawn.sessionId !== childId) throw new Error('Runner returned a different branch session id')
                // Like any other start: the child says which gateway of the catalog it runs on, and what runs instead of its model when it had to be another.
                this.noteSpawnPlan(childId, spawn.plan)
                await this.sendMessage(childId, { text: reference.text, localId, scheduledAt, deliveryMode: 'queue' })
            } catch (error) {
                warning = `Launch outcome is uncertain. Inspect this child before retrying: ${error instanceof Error ? error.message : String(error)}`
            }
            // Merge with CLI metadata using version checks; never overwrite a native binding.
            for (let attempt = 0; attempt < 3; attempt++) {
                const child = this.sessionCache.refreshSession(childId)
                if (!child?.metadata) break
                const result = this.store.sessions.updateSessionMetadata(childId, {
                    ...child.metadata, conversationBranch: { ...branch, state: warning ? 'uncertain' : 'started' }
                }, child.metadataVersion, namespace, { touchUpdatedAt: false })
                if (result.result !== 'version-mismatch') break
            }
            this.sessionCache.refreshSession(childId)
            return { type: 'success', sessionId: childId, ...(warning ? { warning } : {}) }
        } catch (error) {
            return { type: 'error', message: error instanceof Error ? error.message : String(error) }
        } finally {
            this.historyActionsInFlight.delete(sessionId)
        }
    }

    async forkConversation(
        sessionId: string,
        namespace: string,
        messageLocalId?: string,
        latestCompleted = false,
        boundary?: ForkBoundary
    ): Promise<{ type: 'success'; sessionId: string } | { type: 'error'; message: string; code?: ForkBoundaryErrorCode }> {
        const candidate = this.sessionCache.getSessionByNamespace(sessionId, namespace)
        if (candidate?.metadata?.codexResumePending) {
            return { type: 'error', message: 'Codex resume startup is unconfirmed; retry resume or archive to confirm its process stopped before forking' }
        }
        if (this.archivedForkPending(sessionId, namespace) && (!candidate?.metadata?.codexArchivedFork || candidate.active)) {
            return { type: 'error', message: 'Archived fork is pending; wait for its child binding before creating another branch' }
        }
        if (this.historyActionsInFlight.has(sessionId)) {
            return { type: 'error', message: 'Conversation history action already in progress' }
        }
        this.historyActionsInFlight.add(sessionId)
        try {
            return await this.forkConversationUnlocked(sessionId, namespace, messageLocalId, latestCompleted, boundary)
        } finally {
            this.historyActionsInFlight.delete(sessionId)
        }
    }

    /**
     * Re-check a fork-preview boundary against the live transcript, right
     * after the confirm lock is taken and before any flavor dispatch. Returns
     * a human-readable reason when the source moved since the preview.
     */
    /** Admission guards shared by the archived-fork confirm and its preview:
     *  a preview must never answer a boundary the confirm would refuse.
     *  Returns the machine binding the guards verified. */
    private assertArchivedForkEligible(source: Session, namespace: string, messageLocalId?: string): {
        machineId: string
        codexSessionId: string
        path: string
    } {
        const metadata = source.metadata
        // An attached runtime is the desktop's own thread: fork it there,
        // not through HAPI.
        if (metadata?.codexRuntime?.kind === 'attached') {
            throw new Error('Fork external threads in the owning desktop, then use hapi attach')
        }
        if (metadata?.flavor !== 'codex' || !metadata.codexSessionId || !metadata.machineId || !metadata.path) {
            throw new Error('Inactive fork requires a Codex session with native history and a machine binding')
        }
        if (metadata.conversationHistoryDiverged) throw new Error('Conversation history is diverged; refuse further fork/rewind')
        if (this.store.messages.getUninvokedLocalMessages(source.id).length) throw new Error('Session has queued messages')
        const machine = this.getMachine(metadata.machineId)
        if (!machine?.active || machine.namespace !== namespace) throw new Error('Source machine is offline')
        if (!machine.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.ForkArchivedCodex)) {
            throw new Error('Upgrade the source Runner to fork archived Codex sessions')
        }
        const attempt = metadata.codexArchivedFork
        if (attempt && attempt.boundaryLocalId !== messageLocalId) throw new Error('A previous archived fork is pending at another boundary; retry that fork first')
        return { machineId: metadata.machineId, codexSessionId: metadata.codexSessionId, path: metadata.path }
    }

    private boundaryMovedReason(
        sessionId: string,
        source: Session,
        boundary: ForkBoundary,
        expectedMode: ForkBoundary['mode'],
        messageLocalId?: string
    ): string | null {
        if (boundary.mode !== expectedMode) {
            return `Boundary token describes a ${boundary.mode} boundary, not ${expectedMode}`
        }
        if ((expectedMode === 'message' || expectedMode === 'rewind') && boundary.messageLocalId !== messageLocalId) {
            return 'Boundary token does not match the requested message'
        }
        // The preview chose its admission path (live guards vs archived-fork
        // rules) from the source's active state; a transition between preview
        // and confirm routes the confirm onto a path the token was not minted
        // for: an inactive source fails the archived-fork admission (or forks
        // archived state that ignores a live cut), a reopened one runs the
        // live path with an archived cut.
        if (boundary.sourceActive !== undefined && boundary.sourceActive !== source.active) {
            return boundary.sourceActive
                ? 'The source session stopped running since the preview'
                : 'The source session was reopened since the preview'
        }
        if (boundary.epoch !== this.store.messages.getMessageEpoch(sessionId)) {
            return 'Conversation history changed since the preview'
        }
        const rows = this.store.messages.getAllMessages(sessionId)
        switch (boundary.mode) {
            case 'current':
                if (invokedTailSeq(rows) > boundary.tailSeq) {
                    return 'New conversation rows appeared since the preview'
                }
                if (source.thinking) {
                    return 'The source session started running since the preview'
                }
                break
            case 'message': {
                const boundaryRow = rows.find((row) => row.localId === boundary.messageLocalId)
                if (!boundaryRow || boundaryRow.invokedAt == null) {
                    return 'The boundary message is no longer part of the invoked history'
                }
                // A live non-Codex message fork must still be idle at confirm
                // (Codex message forks legitimately run); without this the
                // busy rejection surfaces as an uncoded dead end.
                if (source.thinking && this.resolveFlavor(source) !== 'codex') {
                    return 'The source session started running since the preview'
                }
                break
            }
            case 'latestCompleted':
                // The pinned native turn is re-verified by the runner against
                // native history; epoch covers hub-side truncation.
                // A latestCompleted token is only minted for a running source,
                // so an inactive source at confirm means the runner exited:
                // refresh instead of confirming into the archived path, which
                // ignores the pin.
                if (!source.active) {
                    return 'The source session stopped running since the preview'
                }
                break
            case 'rewind':
                if (invokedTailSeq(rows) > boundary.tailSeq) {
                    return 'New conversation rows appeared since the preview'
                }
                // The rewind confirm demands an idle source; a thinking edge
                // would otherwise fail as an uncoded 'Session is busy'.
                if (source.thinking) {
                    return 'The source session started running since the preview'
                }
                break
        }
        return null
    }

    private dshForkBinding(source: Session, namespace: string): { machineId: string; directory: string; nativeSessionId: string } {
        this.assertConversationHistoryIdle(source, false, false)
        const metadata = source.metadata
        if (metadata?.flavor !== 'dsh' || !metadata.machineId || !metadata.path || !metadata.dshSessionId || metadata.dshForkPending) {
            throw new Error('This DSH session has no native history binding')
        }
        const machine = this.getMachineByNamespace(metadata.machineId, namespace)
        if (!machine?.active || !machine.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.DshHistoricalFork)) {
            throw new Error('The source runner must be online and support DSH historical fork')
        }
        return { machineId: metadata.machineId, directory: metadata.path, nativeSessionId: metadata.dshSessionId }
    }

    private commitDshFork(childId: string, namespace: string, nativeSessionId: string): boolean {
        if (!this.sessionReadyIds.has(childId)) return false
        const child = this.sessionCache.refreshSession(childId)
        if (!child?.active || child.namespace !== namespace || child.metadata?.flavor !== 'dsh'
            || child.metadata.dshSessionId !== nativeSessionId || child.metadata.dshForkPending !== nativeSessionId) return false
        const result = this.store.sessions.updateSessionMetadata(childId, {
            ...child.metadata, dshForkPending: undefined
        }, child.metadataVersion, namespace, { touchUpdatedAt: false })
        if (result.result !== 'success') return false
        this.sessionCache.refreshSession(childId)
        return true
    }

    private dshForkFailure(response: Extract<DshHistoricalForkResponse, { type: 'error' }>): string {
        switch (response.code) {
            case 'unavailable': return 'Native DSH historical fork is unavailable on the source runner'
            case 'unverified': return 'The selected turn could not be verified against native DSH history'
            case 'boundary_moved': return 'The native DSH history boundary changed since preview'
            case 'indeterminate': return 'The native DSH fork outcome was not confirmed; retry only the same preview'
        }
    }

    /**
     * Read-only fork/rewind preview answered by the boundary owner. Runs the
     * same admission guards as confirm, without taking the history-action
     * lock, so previewing never blocks or races a concurrent confirm.
     */
    async forkPreview(
        sessionId: string,
        namespace: string,
        intent: ForkPreviewRequest['intent'],
        messageLocalId?: string
    ): Promise<{ type: 'success'; preview: ForkPreviewResponse } | { type: 'error'; message: string }> {
        const access = this.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return { type: 'error', message: access.reason === 'not-found' ? 'Session not found' : 'Access denied' }
        }
        const source = access.session
        const flavor = this.resolveFlavor(source)
        const history = source.metadata?.capabilities?.conversationHistory
        const guardError = (error: unknown) =>
            ({ type: 'error' as const, message: error instanceof Error ? error.message : String(error) })

        if (intent === 'rewind') {
            if (!source.active) {
                return { type: 'error', message: 'Rewind is not supported for this session' }
            }
            try {
                this.assertConversationHistoryIdle(source)
            } catch (error) {
                return guardError(error)
            }
            if (history?.rewindToMessage !== true) {
                return { type: 'error', message: 'Rewind is not supported for this session' }
            }
            try {
                this.assertInvokedHistoryBoundary(sessionId, messageLocalId!)
            } catch (error) {
                return guardError(error)
            }
            return this.buildForkPreviewResponse(sessionId, source, flavor, 'rewind', messageLocalId)
        }

        // Mirror forkConversation's admission guards on the fork intents: the
        // preview must never open a dialog whose confirm the engine refuses
        // outright. (The rewind confirm runs its own guards, so rewind
        // previews keep theirs.)
        if (source.metadata?.codexResumePending) {
            return { type: 'error', message: 'Codex resume startup is unconfirmed; retry resume or archive to confirm its process stopped before forking' }
        }
        if (this.archivedForkPending(sessionId, namespace) && (!source.metadata?.codexArchivedFork || source.active)) {
            return { type: 'error', message: 'Archived fork is pending; wait for its child binding before creating another branch' }
        }

        if (flavor === 'dsh') {
            if (intent !== 'message' || !messageLocalId) {
                return { type: 'error', message: 'Choose a historical message in this DSH conversation' }
            }
            return this.buildForkPreviewResponse(sessionId, source, flavor, 'message', messageLocalId)
        }

        if (!source.active) {
            // Archived fork is hub-decided and the transcript is static; run
            // the same admission guards as the confirm so the preview cannot
            // answer a boundary the confirm would refuse.
            try {
                this.assertArchivedForkEligible(source, namespace, intent === 'message' ? messageLocalId : undefined)
            } catch (error) {
                return guardError(error)
            }
            if (intent === 'message') {
                try {
                    this.assertInvokedHistoryBoundary(sessionId, messageLocalId!)
                } catch (error) {
                    return guardError(error)
                }
                // forkArchivedCodexSession resolves the native turn from a
                // pending attempt or the conversationHistoryTurns map and
                // throws 'No native history point' without either; refuse the
                // same message up front.
                if (!source.metadata?.codexArchivedFork
                    && !source.metadata?.conversationHistoryTurns?.[messageLocalId!]) {
                    return { type: 'error', message: 'No native history point for this message' }
                }
            }
            return this.buildForkPreviewResponse(sessionId, source, flavor, intent === 'message' ? 'message' : 'current', messageLocalId)
        }

        // The hub resolves the mode from the live session; a running Codex
        // with a verified completed turn previews through that turn.
        let mode: 'current' | 'message' | 'latestCompleted' = intent === 'message' ? 'message' : 'current'
        if (intent === 'current' && flavor === 'codex' && source.thinking
            && history?.forkLatestCompleted === true) {
            mode = 'latestCompleted'
        }

        try {
            this.assertConversationHistoryIdle(source,
                (Boolean(messageLocalId) || mode === 'latestCompleted') && flavor === 'codex')
        } catch (error) {
            return guardError(error)
        }

        if (mode === 'message') {
            if (history?.forkAtMessage !== true) {
                return { type: 'error', message: 'Historical fork is not supported for this session' }
            }
            try {
                this.assertInvokedHistoryBoundary(sessionId, messageLocalId!)
            } catch (error) {
                return guardError(error)
            }
        } else if (mode === 'latestCompleted') {
            // latestCompleted is CLI-decided: an old runner cannot answer it
            // without re-introducing the drift the preview exists to prevent.
            if (history?.forkPreview !== true) {
                return { type: 'error', message: 'Update the runner to preview this fork' }
            }
        } else if (history?.forkCurrent !== true) {
            return { type: 'error', message: 'Fork current is not supported for this session' }
        }

        return this.buildForkPreviewResponse(sessionId, source, flavor, mode, messageLocalId)
    }

    private async buildForkPreviewResponse(
        sessionId: string,
        source: Session,
        flavor: AgentFlavor,
        mode: ForkBoundary['mode'],
        messageLocalId?: string
    ): Promise<{ type: 'success'; preview: ForkPreviewResponse } | { type: 'error'; message: string }> {
        // A preview-capable shared runtime decides its own boundary: ask it
        // where the native history cut sits instead of mirroring it from hub
        // rows. Every other flavor is hub-decided and answered from rows.
        let nativeCut: { nativeTurnId?: string; cutBeforeLocalId?: string } = {}
        let rows = this.store.messages.getAllMessages(sessionId)
        if (mode !== 'rewind' && source.active && flavor === 'codex'
            && source.metadata?.capabilities?.conversationHistory?.forkPreview === true) {
            // The native cut and the hub transcript must describe the same
            // history: fingerprint the transcript before the boundary RPC and
            // reject when a turn completes in between, so the token never pins
            // a tail the sampled cut does not cover (same guard as the
            // OpenCode rewind reservation).
            const fingerprintBefore = createHash('sha256').update(JSON.stringify(rows)).digest('hex')
            try {
                nativeCut = await this.rpcGateway.previewForkBoundary(sessionId,
                    mode === 'message' ? { mode, messageLocalId } : { mode })
            } catch (error) {
                return { type: 'error', message: error instanceof Error ? error.message : String(error) }
            }
            rows = this.store.messages.getAllMessages(sessionId)
            if (createHash('sha256').update(JSON.stringify(rows)).digest('hex') !== fingerprintBefore) {
                return { type: 'error', message: 'The source conversation changed while the preview was prepared; try again' }
            }
        }
        let resolved: ResolvedBoundary<StoredMessage>
        try {
            if (flavor === 'dsh' && mode === 'message' && messageLocalId) {
                const { machineId, ...binding } = this.dshForkBinding(source, source.namespace)
                const { prefix, ...proof } = projectDshForkProof(rows, messageLocalId)
                const epoch = this.store.messages.getMessageEpoch(sessionId)
                const response = await this.rpcGateway.dshHistoricalFork(machineId, source.namespace, {
                    action: 'preview', ...binding, ...proof
                })
                if (response.type === 'error') throw new Error(this.dshForkFailure(response))
                if (response.type !== 'preview') throw new Error('The source runner did not verify this DSH preview')
                const refreshed = this.getSessionByNamespace(sessionId, source.namespace)
                if (!refreshed || refreshed.active !== source.active || refreshed.metadata?.dshSessionId !== binding.nativeSessionId
                    || refreshed.metadata?.machineId !== machineId || refreshed.metadata?.path !== binding.directory
                    || epoch !== this.store.messages.getMessageEpoch(sessionId)
                    || JSON.stringify(rows) !== JSON.stringify(this.store.messages.getAllMessages(sessionId))) {
                    throw new Error('The source conversation changed while the preview was prepared; try again')
                }
                this.dshForkBinding(refreshed, source.namespace)
                const keptProof = createHash('sha256').update(JSON.stringify(proof.turns.slice(0, proof.keptTurnCount))).digest('hex')
                nativeCut = { nativeTurnId: `${response.endSeq}:${randomUUID()}:${keptProof}` }
                const prefixIds = new Set(prefix.map(row => row.id))
                resolved = { prefix, excluded: rows.filter(row => row.invokedAt != null && !prefixIds.has(row.id)), tailSeq: invokedTailSeq(rows) }
            } else {
                resolved = mode === 'rewind'
                    ? resolveRewindBoundary(rows, messageLocalId!)
                    : resolveForkBoundary(rows, { mode, messageLocalId, cutBeforeLocalId: nativeCut.cutBeforeLocalId })
            }
        } catch (error) {
            return { type: 'error', message: error instanceof Error ? error.message : String(error) }
        }
        const toRow = (message: StoredMessage): ForkPreviewRow =>
            ({ id: message.id, seq: message.seq, localId: message.localId, content: message.content, createdAt: message.createdAt, invokedAt: message.invokedAt })
        const keptTail = resolved.prefix.slice(-FORK_PREVIEW_TAIL_ROWS).map(toRow)
        const excluded = mode === 'rewind'
            ? resolved.excluded.slice(0, FORK_PREVIEW_TAIL_ROWS).map(toRow)
            : resolved.excluded.slice(0, 1).map(toRow)
        const preview: ForkPreviewResponse = {
            mode,
            boundary: {
                v: 1,
                mode,
                ...(messageLocalId && (mode === 'message' || mode === 'rewind') ? { messageLocalId } : {}),
                ...(nativeCut.nativeTurnId ? { nativeTurnId: nativeCut.nativeTurnId } : {}),
                sourceActive: source.active,
                epoch: this.store.messages.getMessageEpoch(sessionId),
                tailSeq: resolved.tailSeq
            },
            keptTail,
            excluded,
            counts: { kept: resolved.prefix.length, excluded: resolved.excluded.length }
        }
        return { type: 'success', preview }
    }

    private async forkConversationUnlocked(
        sessionId: string,
        namespace: string,
        messageLocalId?: string,
        latestCompleted = false,
        boundary?: ForkBoundary
    ): Promise<{ type: 'success'; sessionId: string } | { type: 'error'; message: string; code?: ForkBoundaryErrorCode }> {
        const access = this.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return { type: 'error', message: access.reason === 'not-found' ? 'Session not found' : 'Access denied' }
        }
        let source = access.session
        if (boundary) {
            const expectedMode: ForkBoundary['mode'] = messageLocalId ? 'message' : latestCompleted ? 'latestCompleted' : 'current'
            const moved = this.boundaryMovedReason(sessionId, source, boundary, expectedMode, messageLocalId)
            if (moved) {
                return { type: 'error', message: moved, code: 'boundary_moved' }
            }
        }
        if (latestCompleted && (messageLocalId || !source.active || this.resolveFlavor(source) !== 'codex'
            || source.metadata?.capabilities?.conversationHistory?.forkLatestCompleted !== true)) {
            return { type: 'error', message: 'No verified completed turn is available for this session' }
        }
        const dsh = this.resolveFlavor(source) === 'dsh'
        const sourceDshId = dsh ? source.metadata?.dshSessionId : undefined
        if (!source.active && !dsh) return this.forkArchivedCodexSession(source, namespace, messageLocalId)
        const dshBoundary = dsh && boundary?.nativeTurnId?.match(/^(\d+):([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}):([a-f0-9]{64})$/i)
        try {
            this.assertConversationHistoryIdle(source, (Boolean(messageLocalId) || latestCompleted) && this.resolveFlavor(source) === 'codex', !dsh)
        } catch (error) {
            return { type: 'error', message: error instanceof Error ? error.message : String(error) }
        }
        if (dsh && (!messageLocalId || !dshBoundary || !Number.isSafeInteger(Number(dshBoundary[1])))) {
            return { type: 'error', message: 'Preview a verified historical DSH turn before forking' }
        }

        const history = source.metadata?.capabilities?.conversationHistory
        if (messageLocalId) {
            if (!dsh && history?.forkAtMessage !== true) {
                return { type: 'error', message: 'Historical fork is not supported for this session' }
            }
            try {
                this.assertInvokedHistoryBoundary(sessionId, messageLocalId)
            } catch (error) {
                return { type: 'error', message: error instanceof Error ? error.message : String(error) }
            }
        } else if (history?.forkCurrent !== true) {
            return { type: 'error', message: 'Fork current is not supported for this session' }
        }

        const machineId = source.metadata?.machineId
        const directory = source.metadata?.path
        if (!machineId || !directory) {
            return { type: 'error', message: 'Session is missing machine or path metadata' }
        }

        let rpcResult: Awaited<ReturnType<RpcGateway['forkConversation']>>
        let dshPrefix: StoredMessage[] | undefined
        const dshChildId = dshBoundary && messageLocalId
            ? branchSessionId(namespace, sessionId, `${dshBoundary[2]}:${dshBoundary[1]}:${messageLocalId}`)
            : undefined
        try {
            if (dsh && dshBoundary && dshChildId && messageLocalId) {
                const { machineId: boundMachine, ...binding } = this.dshForkBinding(source, namespace)
                const { prefix, ...proof } = projectDshForkProof(this.store.messages.getAllMessages(sessionId), messageLocalId)
                const keptProof = createHash('sha256').update(JSON.stringify(proof.turns.slice(0, proof.keptTurnCount))).digest('hex')
                if (keptProof !== dshBoundary[3]) {
                    return { type: 'error', code: 'boundary_moved', message: 'The verified DSH history prefix changed since preview' }
                }
                dshPrefix = prefix
                const endSeq = Number(dshBoundary[1])
                const operationId = dshBoundary[2]!
                const result = await this.rpcGateway.dshHistoricalFork(boundMachine, namespace, {
                    action: 'fork', ...binding, ...proof, expectedEndSeq: endSeq, operationId
                })
                if (result.type === 'error') {
                    return { type: 'error', message: this.dshForkFailure(result),
                        ...(result.code === 'boundary_moved' ? { code: 'boundary_moved' as const } : {}) }
                }
                if (result.type !== 'fork' || result.operationId !== operationId || result.endSeq !== endSeq
                    || result.nativeSessionId === binding.nativeSessionId) {
                    throw new Error('The source runner did not verify an independent DSH fork')
                }
                const existing = this.getSessionByNamespace(dshChildId, namespace)
                if (existing) {
                    const sameChild = existing.metadata?.forkedFrom === sessionId && existing.metadata?.machineId === boundMachine
                        && existing.metadata?.flavor === 'dsh' && existing.metadata?.path === binding.directory
                    if (sameChild && existing.metadata?.dshSessionId === result.nativeSessionId && !existing.metadata?.dshForkPending) {
                        return { type: 'success', sessionId: existing.id }
                    }
                    if (!sameChild || existing.metadata?.dshForkPending !== result.nativeSessionId) {
                        throw new Error('The existing HAPI session is not the pending DSH fork child')
                    }
                    if (this.commitDshFork(existing.id, namespace, result.nativeSessionId)) {
                        return { type: 'success', sessionId: existing.id }
                    }
                    // Keep the pending input fence while stopping the old wrapper.
                    // A retry reuses the original native receipt; it never forks again.
                    await this.cleanupFailedForkChild(existing.id, boundMachine, true, namespace)
                }
                rpcResult = { nativeSessionId: result.nativeSessionId }
            } else {
                rpcResult = await this.rpcGateway.forkConversation(
                    sessionId,
                    latestCompleted
                        ? { latestCompleted: true, ...(boundary?.nativeTurnId ? { lastTurnId: boundary.nativeTurnId } : {}) }
                        : messageLocalId
                            ? { messageLocalId }
                            : boundary?.nativeTurnId ? { lastTurnId: boundary.nativeTurnId } : {}
                )
            }
        } catch (error) {
            return { type: 'error', message: error instanceof Error ? error.message : String(error) }
        }

        if (
            rpcResult &&
            typeof rpcResult === 'object' &&
            'error' in rpcResult &&
            typeof rpcResult.error === 'string' &&
            rpcResult.error.trim()
        ) {
            return { type: 'error', message: rpcResult.error }
        }

        if (
            !rpcResult ||
            typeof rpcResult !== 'object' ||
            !('nativeSessionId' in rpcResult) ||
            !rpcResult.nativeSessionId
        ) {
            return { type: 'error', message: 'Native fork did not return a session id' }
        }
        if (latestCompleted && (!rpcResult.sessionId || !rpcResult.completedTurnId)) {
            return { type: 'error', message: 'Runner did not verify the completed-turn fork boundary' }
        }
        if (rpcResult.sessionId) {
            const child = await this.validateSharedChild(source, rpcResult.sessionId, rpcResult.nativeSessionId)
            if (!child || child.metadata?.forkedFrom !== sessionId) return { type: 'error', message: 'Invalid shared-runtime fork binding' }
            this.restoreForkSummaryMetadata(child.id, namespace, buildForkSessionSummary(source.metadata))
            return { type: 'success', sessionId: child.id }
        }

        // Native fork RPC can race CLI metadata/transcript updates. Construct
        // the child only from a fresh source snapshot, never the pre-RPC row.
        const refreshedSource = this.sessionCache.refreshSession(sessionId)
        if (!refreshedSource || refreshedSource.namespace !== namespace) {
            return { type: 'error', message: 'Source session disappeared after native fork' }
        }
        source = refreshedSource

        const flavor = this.resolveFlavor(source)
        if (dsh && (flavor !== 'dsh' || source.metadata?.machineId !== machineId || source.metadata?.path !== directory
            || source.metadata?.dshSessionId !== sourceDshId
            || !boundary || this.boundaryMovedReason(sessionId, source, boundary, 'message', messageLocalId))) {
            return { type: 'error', code: 'boundary_moved', message: 'The source conversation changed during the DSH fork' }
        }
        if (flavor === 'opencode'
            && (rpcResult.opencodeHistoryCheckpoint?.sessionId !== rpcResult.nativeSessionId
                || rpcResult.opencodeHistoryCheckpoint.localMessageIds?.length !== 0
                || rpcResult.opencodeHistoryCheckpoint.localPublicationPending)) {
            return { type: 'error', message: 'OpenCode fork did not return a verified child history checkpoint' }
        }
        const childId = dshChildId || randomUUID()
        let prefix
        try {
            prefix = dshPrefix ?? resolveForkBoundary(this.store.messages.getAllMessages(sessionId), {
                mode: messageLocalId ? 'message' : 'current',
                messageLocalId
            }).prefix
        } catch (error) {
            return { type: 'error', message: error instanceof Error ? error.message : String(error) }
        }
        const copiedLocalIds = new Set(
            prefix.flatMap((message) => (message.localId ? [message.localId] : []))
        )
        const forkSummary = buildForkSessionSummary(source.metadata)
        const childMetadata: Record<string, unknown> = {
            path: directory,
            host: source.metadata?.host ?? 'unknown',
            machineId,
            flavor,
            ...(forkSummary ? { summary: forkSummary } : {}),
            forkedFrom: sessionId,
            startedBy: 'runner',
            capabilities: source.metadata?.capabilities,
            // The child starts on the parent's model: on the same gateway of the catalog, when that names one.
            ...(source.metadata?.modelSourceId ? { modelSourceId: source.metadata.modelSourceId } : {}),
            conversationHistoryPoints: Object.fromEntries(
                Object.entries(source.metadata?.conversationHistoryPoints ?? {})
                    .filter(([localId]) => copiedLocalIds.has(localId))
            ),
            conversationHistoryIndexes: Object.fromEntries(
                Object.entries(source.metadata?.conversationHistoryIndexes ?? {})
                    .filter(([localId]) => copiedLocalIds.has(localId))
            ),
            conversationHistoryTurns: Object.fromEntries(
                Object.entries(source.metadata?.conversationHistoryTurns ?? {})
                    .filter(([localId]) => copiedLocalIds.has(localId))
            ),
            conversationHistoryEntryIds: Object.fromEntries(
                Object.entries(source.metadata?.conversationHistoryEntryIds ?? {})
                    .filter(([localId]) => copiedLocalIds.has(localId))
            )
        }
        if (flavor === 'codex') {
            childMetadata.codexSessionId = rpcResult.nativeSessionId
        } else if (flavor === 'opencode') {
            childMetadata.opencodeHistoryCheckpoint = rpcResult.opencodeHistoryCheckpoint
            childMetadata.opencodeForkPending = true
        } else if (flavor === 'dsh') {
            childMetadata.dshForkPending = rpcResult.nativeSessionId
        } else if (flavor === 'grok') {
            childMetadata.grokSessionId = rpcResult.nativeSessionId
        } else if (flavor === 'pi') {
            childMetadata.piSessionId = rpcResult.nativeSessionId
        } else if (flavor === 'claude') {
            // Child will bind the forked Claude id after --fork-session starts.
            childMetadata.claudeSessionId = rpcResult.forkSession ? undefined : rpcResult.nativeSessionId
        }

        // A Pi native fork already carries the branch's authoritative model and
        // thinking state. Do not replay the source wrapper's current overrides
        // onto the child; the resumed child will report its own get_state.
        const forkModel = flavor === 'pi' ? undefined : source.model ?? undefined
        const forkEffort = flavor === 'pi' ? undefined : source.effort ?? undefined

        let childCreated = false
        let spawnAttempted = false
        if (dsh) this.historyActionsInFlight.add(childId)
        try {
            this.sessionCache.getOrCreateSession(
                `fork:${childId}`,
                childMetadata,
                null,
                namespace,
                forkModel,
                forkEffort,
                source.modelReasoningEffort ?? undefined,
                childId
            )
            childCreated = true

            // Native fork keeps agent context, but the new HAPI row starts empty.
            // Hydrate the transcript prefix so web navigation is not a blank thread.
            this.store.messages.copyMessagesToSession(
                childId,
                prefix.map((message) => ({
                    content: message.content,
                    createdAt: message.createdAt,
                    localId: message.localId,
                    invokedAt: message.invokedAt,
                    scheduledAt: message.scheduledAt
                }))
            )
            this.sessionCache.rebuildTodosFromTranscript(childId)
            this.sessionCache.refreshSession(childId)

            spawnAttempted = true
            const spawn = await this.rpcGateway.spawnSession(
                machineId,
                directory,
                flavor,
                forkModel,
                source.modelReasoningEffort ?? undefined,
                undefined,
                'simple',
                undefined,
                rpcResult.nativeSessionId,
                forkEffort,
                source.permissionMode,
                source.serviceTier ?? undefined,
                childId,
                source.collaborationMode,
                undefined,
                undefined,
                rpcResult.forkSession === true,
                undefined,
                rpcResult.resumeSessionAt,
                ...(dsh ? [namespace] as const : [] as const)
            )
            if (spawn.type !== 'success') {
                throw new Error(spawn.message)
            }
            if (dsh && spawn.sessionId !== childId) throw new Error('The runner did not bind the requested DSH fork child')
            // Like any other start: the child says which gateway of the catalog it runs on, and what runs instead of its model when it had to be another.
            this.noteSpawnPlan(childId, spawn.plan)
            // CLI bootstrap can replace the provisional fork metadata before
            // the child becomes ready. Restore the generated fork title only
            // when startup left the child without an explicit title or summary.
            this.restoreForkSummaryMetadata(childId, namespace, forkSummary)

            // Claude fork is spawn+flag, not an RPC-time snapshot. Keep the
            // source history lock (caller holds historyActionsInFlight) until
            // the child binds a distinct native id — otherwise the source can
            // advance before --fork-session materializes.
            if (flavor === 'claude' && rpcResult.forkSession === true) {
                const bound = await this.waitForClaudeForkBound(childId, rpcResult.nativeSessionId)
                if (!bound) {
                    throw new Error('Claude fork did not materialize before timeout')
                }
            }

            // Grok forks at RPC time, but spawn may still fall back to a blank
            // session if load fails. Do not report success until the child is
            // bound to the exact forked native id.
            if (flavor === 'grok') {
                const bound = await this.waitForExactNativeForkBound(
                    childId, rpcResult.nativeSessionId, 'grokSessionId', false
                )
                if (!bound) {
                    throw new Error('Grok fork could not load the forked native session')
                }
            }

            if (flavor === 'pi') {
                const bound = await this.waitForExactNativeForkBound(
                    childId, rpcResult.nativeSessionId, 'piSessionId', true
                )
                if (!bound) {
                    throw new Error('Pi fork could not load the exact native session before ready')
                }
            }

            if (flavor === 'opencode') {
                // The CLI seeds opencodeSessionId from the resume id before ACP
                // initialize, so only the validated session-ready fence proves
                // the forked native session actually loaded.
                const bound = await this.waitForExactNativeForkBound(
                    childId, rpcResult.nativeSessionId, 'opencodeSessionId', true
                )
                if (!bound) {
                    throw new Error('OpenCode fork could not load the forked native session')
                }
                this.completeOpencodeForkValidation(childId, namespace)
            }

            if (flavor === 'dsh') {
                // No native id is pre-seeded for a DSH child. It must be written
                // by the newly spawned wrapper after the strict native resume.
                if (!await this.waitForExactNativeForkBound(childId, rpcResult.nativeSessionId, 'dshSessionId', true, 150_000)
                    || !this.commitDshFork(childId, namespace, rpcResult.nativeSessionId)) {
                    throw new Error('DSH fork could not load the exact native session')
                }
            }

            return { type: 'success', sessionId: childId }
        } catch (error) {
            if (childCreated) {
                // deleteSession rejects a history-action lock. The persisted
                // DSH pending marker still blocks input while cleanup runs.
                if (dsh) this.historyActionsInFlight.delete(childId)
                try {
                    await this.cleanupFailedForkChild(childId, machineId, spawnAttempted, dsh ? namespace : undefined)
                } catch (cleanupError) {
                    const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
                    return { type: 'error', message: `Fork failed; child cleanup was not confirmed: ${message}` }
                }
            }
            return { type: 'error', message: error instanceof Error ? error.message : String(error) }
        } finally {
            if (dsh) this.historyActionsInFlight.delete(childId)
        }
    }

    /** Kill an active fork child (if any) then delete the HAPI row. */
    private async cleanupFailedForkChild(
        childId: string,
        machineId: string,
        spawnAttempted: boolean,
        namespace?: string
    ): Promise<void> {
        if (spawnAttempted) {
            const status = namespace
                ? await this.rpcGateway.stopRunnerSession(machineId, childId, { namespace })
                : await this.rpcGateway.stopRunnerSession(machineId, childId)
            if (status === 'still_alive' || status === 'unknown') {
                throw new Error('Fork child termination was not confirmed')
            }
        }
        const child = this.sessionCache.refreshSession(childId)
        if (child?.active) {
            this.handleSessionEnd({ sid: childId, time: Date.now(), reason: 'error' })
        }
        await this.deleteSession(childId)
    }

    async rewindConversation(
        sessionId: string,
        namespace: string,
        messageLocalId: string,
        boundary?: ForkBoundary
    ): Promise<{ type: 'success' } | { type: 'error'; message: string; code?: RewindConversationErrorCode; hydrateFailed?: boolean }> {
        if (this.historyActionsInFlight.has(sessionId)) {
            return { type: 'error', message: 'Conversation history action already in progress' }
        }
        this.historyActionsInFlight.add(sessionId)
        try {
            return await this.rewindConversationUnlocked(sessionId, namespace, messageLocalId, boundary)
        } finally {
            this.historyActionsInFlight.delete(sessionId)
        }
    }

    async deleteMessages(
        sessionId: string,
        messageId: string,
        namespace: string,
        options: Partial<DeleteMessageRequest> = {}
    ): Promise<
        | DeleteMessageResponse
        | {
            ok: false
            error: string
            code:
                | 'not_found'
                | 'queued_message'
                | 'invalid_request'
                | 'unsupported_flavor'
                | 'epoch_mismatch'
                | 'busy'
                | DeleteMessagesRpcErrorCode
            currentEpoch?: number
        }
    > {
        if (this.historyActionsInFlight.has(sessionId)) {
            return { ok: false, code: 'busy', error: 'Conversation history action already in progress' }
        }
        this.historyActionsInFlight.add(sessionId)
        try {
            const session = this.sessionCache.getSessionByNamespace(sessionId, namespace)
            if (!session) {
                return { ok: false, code: 'not_found', error: 'Session not found' }
            }

            const flavor = this.resolveFlavor(session)
            if (flavor !== 'dsh' && flavor !== 'claude') {
                return {
                    ok: false,
                    code: 'unsupported_flavor',
                    error: `Message deletion is not supported for flavor "${flavor}"`
                }
            }

            const currentEpoch = this.store.messages.getMessageEpoch(sessionId)
            if (options.expectedEpoch !== undefined && options.expectedEpoch !== currentEpoch) {
                return {
                    ok: false,
                    code: 'epoch_mismatch',
                    error: `Message epoch mismatch (expected ${options.expectedEpoch}, current ${currentEpoch})`,
                    currentEpoch
                }
            }

            if (session.active) {
                try {
                    this.assertConversationHistoryIdle(session)
                } catch (error) {
                    return {
                        ok: false,
                        code: 'busy',
                        error: error instanceof Error ? error.message : String(error)
                    }
                }
            } else {
                if (session.metadata?.conversationHistoryDiverged === true) {
                    return { ok: false, code: 'busy', error: 'Conversation history is diverged; refuse message deletion' }
                }
                if (session.metadata?.claudeRewind) {
                    return { ok: false, code: 'busy', error: 'A Claude rewind is pending; send a message to settle it first' }
                }
            }

            const mode = options.mode ?? 'message'
            const allMessages = this.store.messages.getAllMessages(sessionId)
            const closure = computeMessageDeletionClosure(allMessages, messageId, mode, session.metadata)
            if (!closure.ok) {
                return closure
            }

            const plannedStrategy: DeleteMessageResponse['nativeStrategy'] = session.active ? 'restarted' : 'on-disk'
            if (options.dryRun === true) {
                return {
                    ok: true,
                    deletedMessageIds: closure.deletedMessageIds,
                    deletedCount: closure.deletedMessageIds.length,
                    epoch: currentEpoch,
                    nativeStrategy: plannedStrategy,
                    ...(closure.expandedReason ? { expandedReason: closure.expandedReason } : {})
                }
            }

            // Perform native deletion FIRST; only mutate Hub SQLite after native succeeds.
            let nativeResult: Awaited<ReturnType<RpcGateway['deleteMessages']>>
            try {
                if (session.active) {
                    nativeResult = await this.rpcGateway.deleteMessages(sessionId, {
                        mode,
                        targets: closure.nativeTargets,
                        totalUserTurns: closure.totalUserTurns
                    })
                } else {
                    const machineId = session.metadata?.machineId
                    const directory = session.metadata?.path
                    const nativeSessionId = flavor === 'dsh'
                        ? session.metadata?.dshSessionId
                        : session.metadata?.claudeSessionId
                    if (!machineId || !directory || !nativeSessionId) {
                        return {
                            ok: false,
                            code: 'unavailable',
                            error: 'Session is missing native identity or machine binding for offline deletion'
                        }
                    }
                    nativeResult = await this.rpcGateway.deleteNativeMessages(
                        machineId,
                        {
                            flavor,
                            nativeSessionId,
                            directory,
                            mode,
                            targets: closure.nativeTargets,
                            totalUserTurns: closure.totalUserTurns
                        },
                        namespace
                    )
                }
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                const code = error instanceof RpcTargetMissingError ? 'unavailable' : 'failed'
                return { ok: false, code, error: message }
            }

            if (!nativeResult.ok) {
                return {
                    ok: false,
                    code: nativeResult.code ?? 'failed',
                    error: nativeResult.error
                }
            }

            const { epoch } = this.store.messages.deleteMessagesByIds(sessionId, closure.deletedMessageIds)
            this.scrubHistoryLocators(sessionId, namespace)
            this.sessionCache.rebuildTodosFromTranscript(sessionId)
            // Bare messages-invalidated (omit `reason`) so existing Web & Android clients cleanly clear & refetch.
            this.eventPublisher.emit({
                type: 'messages-invalidated',
                sessionId,
                namespace
            })
            this.sessionCache.refreshSession(sessionId)

            return {
                ok: true,
                deletedMessageIds: closure.deletedMessageIds,
                deletedCount: closure.deletedMessageIds.length,
                epoch,
                nativeStrategy: nativeResult.nativeStrategy,
                ...(closure.expandedReason ? { expandedReason: closure.expandedReason } : {})
            }
        } finally {
            this.historyActionsInFlight.delete(sessionId)
        }
    }

    /**
     * Hub-restart recovery for interrupted Claude rewind RPCs: if a committed
     * `claudeRewind` intent persisted in metadata still has its boundary in SQLite,
     * apply the idempotent transcript cut before accepting CLI or user traffic.
     */
    private reconcilePendingClaudeRewinds(): void {
        for (const session of this.sessionCache.getSessions()) {
            this.reconcilePendingClaudeRewind(session)
        }
    }

    /** Clear the in-flight RPC marker only if it still belongs to the same rewind request. */
    private clearClaudeRewindInFlight(sessionId: string, messageLocalId: string): void {
        if (this.claudeRewindRpcsInFlight.get(sessionId) === messageLocalId) {
            this.claudeRewindRpcsInFlight.delete(sessionId)
        }
    }

    /** Idempotently reconcile a persisted claudeRewind intent when no matching rewind RPC is active. */
    private reconcilePendingClaudeRewind(session: Session | undefined): void {
        if (!session) {
            return
        }
        const stored = this.store.sessions.getSession(session.id)
        const rawMetadata = asRecord(stored?.metadata)
        const hasRawRewind = rawMetadata !== null && rawMetadata.claudeRewind !== undefined
        const intent = session.metadata?.claudeRewind
        if (!intent && !hasRawRewind) {
            return
        }
        if (session.metadata?.conversationHistoryDiverged === true || rawMetadata?.conversationHistoryDiverged === true) {
            return
        }

        const truncateFromLocalId = typeof intent?.truncateFromLocalId === 'string' && intent.truncateFromLocalId.length > 0
            ? intent.truncateFromLocalId
            : null
        if (truncateFromLocalId && this.claudeRewindRpcsInFlight.get(session.id) === truncateFromLocalId) {
            return
        }
        if (!truncateFromLocalId) {
            if (session.metadata) {
                this.markConversationHistoryDiverged(session.id, session.namespace)
            } else if (rawMetadata && stored) {
                const { claudeRewind: _invalid, ...rest } = rawMetadata
                this.store.sessions.updateSessionMetadata(
                    session.id,
                    { ...rest, conversationHistoryDiverged: true } as unknown as Session['metadata'],
                    stored.metadataVersion,
                    session.namespace,
                    { touchUpdatedAt: false }
                )
                this.sessionCache.refreshSession(session.id)
            }
            return
        }

        const states = this.store.messages.getLocalMessageStates(session.id, [truncateFromLocalId])
        if (states.length === 0) {
            // Already truncated (RPC reply, catch recovery, or prior startup).
            // Record the commitment so the CLI's native proof can clear the
            // intent instead of holding it until the next restart.
            this.markClaudeRewindCutApplied(session.id, session.namespace, truncateFromLocalId)
            return
        }

        const targetState = states[0]
        // The cut is bounded by the intent's discardedThroughSeq: uninvoked
        // rows queued after that bound are newer input the recovery cut must
        // preserve, not evidence of an unsafe transcript. Intents without a
        // bound (written by an older CLI or hub) cut unbounded, so any
        // uninvoked row still blocks the cut.
        const discardedThroughSeq = intent?.discardedThroughSeq
        const uninvokedMessages = this.store.messages.getUninvokedLocalMessages(session.id)
        const hasUninvokedMessages = discardedThroughSeq === undefined
            ? uninvokedMessages.length > 0
            : uninvokedMessages.some((message) => message.seq <= discardedThroughSeq)
        const isClaudeSession = session.metadata?.flavor === undefined || session.metadata.flavor === 'claude'
        if (!isClaudeSession || targetState?.invokedAt == null || hasUninvokedMessages) {
            this.markConversationHistoryDiverged(session.id, session.namespace)
            return
        }

        try {
            this.truncateHubTranscriptFrom(session.id, session.namespace, truncateFromLocalId, intent?.discardedThroughSeq)
        } catch {
            this.markConversationHistoryDiverged(session.id, session.namespace)
        }
    }

    /**
     * Hub-side half of a rewind: delete the transcript from the keyed localId
     * on, refresh derived state, and tell clients to refetch. Runs once, at
     * rewind-RPC success — the native re-arm is the CLI's durable intent, so
     * no later metadata-driven truncation pass can eat post-rewind turns.
     * `discardedThroughSeq` is the newest row that existed when the rewind was
     * dispatched: a delayed or recovery cut never deletes rows created later.
     */
    private truncateHubTranscriptFrom(
        sessionId: string,
        namespace: string,
        truncateFromLocalId: string,
        discardedThroughSeq?: number
    ): void {
        this.store.messages.truncateMessagesFromLocalId(sessionId, truncateFromLocalId, [], discardedThroughSeq)
        this.scrubHistoryLocators(sessionId, namespace)
        this.sessionCache.rebuildTodosFromTranscript(sessionId)
        this.markClaudeRewindCutApplied(sessionId, namespace, truncateFromLocalId)
        this.eventPublisher.emit({
            type: 'messages-invalidated',
            sessionId,
            namespace,
            reason: 'rewind',
            truncateFromLocalId
        })
        this.sessionCache.refreshSession(sessionId)
    }

    /**
     * Record on the intent that this hub has applied the transcript cut.
     *
     * The CLI owns the native branch and deletes the intent as soon as its
     * proof (post-rewind input re-parented onto the kept boundary) lands. A
     * transient disconnect can drop the rewind RPC reply, so the proof may be
     * observed while the hub cut has not happened yet: the pending guard then
     * skips reconciliation for this hub process, and the deletion would leave
     * the transcript mismatched with no intent left to repair it. The marker
     * is what lets the CLI tell the two apart - it only clears the intent once
     * the cut is confirmed, so the timeout/reconnect reconcile still finds it.
     */
    private markClaudeRewindCutApplied(sessionId: string, namespace: string, truncateFromLocalId: string): void {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const session = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!session?.metadata) return
            const intent = asRecord(session.metadata.claudeRewind)
            if (intent === null || intent.truncateFromLocalId !== truncateFromLocalId || intent.hubCutApplied === true) return
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                { ...session.metadata, claudeRewind: { ...intent, hubCutApplied: true } },
                session.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                // A CLI holding native proof clears the intent on this update;
                // without the push it waits for its next write or a reconnect,
                // keeping fork/rewind blocked on an already-applied cut.
                this.emitCliSessionMetadataUpdate(sessionId)
                return
            }
            if (result.result !== 'version-mismatch') return
        }
    }

    /**
     * A `claudeRewind` intent visible in hub metadata means the rewind is
     * committed: the CLI's unknown-outcome settlement arms the native boundary
     * as soon as it sees the intent (flush timeout released the local launch),
     * so the hub transcript cut has to happen here too. The RPC reply can be a
     * rejection that was produced after the write landed; deleting the intent
     * then would leave the hub with turns the native side already dropped.
     * Returns the truncate key when that committed intent matches the request.
     */
    private committedClaudeRewindLocalId(sessionId: string, messageLocalId: string): string | null {
        const intent = asRecord(asRecord(this.sessionCache.refreshSession(sessionId)?.metadata)?.claudeRewind)
        const truncateFromLocalId = typeof intent?.truncateFromLocalId === 'string' && intent.truncateFromLocalId.length > 0
            ? intent.truncateFromLocalId
            : null
        return truncateFromLocalId === messageLocalId ? truncateFromLocalId : null
    }

    /**
     * Drop a `claudeRewind` intent that the RPC outcome proved was never
     * committed: this rewind's own target (`messageLocalId`), or a stale
     * intent for an older target whose retrying metadata write lost its
     * version race (that write's rejection finds nothing matching and lands
     * here). Leaving one behind would arm a bogus native boundary on the next
     * start and block history actions behind the pending-rewind guard.
     */
    private clearUncommittedClaudeRewind(sessionId: string, namespace: string): void {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const session = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!session?.metadata) return
            if (asRecord(session.metadata.claudeRewind) === null) return

            const { claudeRewind: _cleared, ...nextMetadata } = session.metadata
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                nextMetadata,
                session.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return
            }
            if (result.result !== 'version-mismatch') return
        }
    }

    private async rewindConversationUnlocked(
        sessionId: string,
        namespace: string,
        messageLocalId: string,
        boundary?: ForkBoundary
    ): Promise<{ type: 'success' } | { type: 'error'; message: string; code?: RewindConversationErrorCode; hydrateFailed?: boolean }> {
        const access = this.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return { type: 'error', message: access.reason === 'not-found' ? 'Session not found' : 'Access denied' }
        }
        const session = access.session
        if (boundary) {
            const moved = this.boundaryMovedReason(sessionId, session, boundary, 'rewind', messageLocalId)
            if (moved) {
                return { type: 'error', message: moved, code: 'boundary_moved' }
            }
        }
        try {
            this.assertConversationHistoryIdle(session)
        } catch (error) {
            return { type: 'error', message: error instanceof Error ? error.message : String(error) }
        }
        if (session.metadata?.capabilities?.conversationHistory?.rewindToMessage !== true) {
            return { type: 'error', message: 'Rewind is not supported for this session' }
        }
        try {
            this.assertInvokedHistoryBoundary(sessionId, messageLocalId)
        } catch (error) {
            return { type: 'error', message: error instanceof Error ? error.message : String(error) }
        }

        if (session.metadata?.flavor === 'opencode') return await this.rewindOpenCode(session, namespace, messageLocalId)

        this.claudeRewindRpcsInFlight.set(sessionId, messageLocalId)
        // The CLI persists this bound with its intent, so recovery after a
        // lost reply or a hub restart cuts exactly what was discarded now.
        const discardedThroughSeq = this.store.messages.getMaxSeq(sessionId)
        let rpcResult: Awaited<ReturnType<RpcGateway['rewindConversation']>>
        try {
            rpcResult = await this.rpcGateway.rewindConversation(sessionId, { messageLocalId, discardedThroughSeq })
        } catch (error) {
            // Crash window: the runner persists the durable rewind intent
            // BEFORE it starts the restart teardown, and the native branch
            // re-arms from that intent on the next start. If the intent for
            // exactly this rewind is already visible here, the rewind is
            // committed - truncate now (idempotent with the success path)
            // instead of leaving the hub transcript diverged from the native
            // side that will inevitably cut the same turns.
            try {
                this.sessionCache.refreshSession(sessionId)
                const intent = this.getSession(sessionId)?.metadata?.claudeRewind as { truncateFromLocalId?: string } | undefined
                if (intent?.truncateFromLocalId === messageLocalId) {
                    try {
                        this.truncateHubTranscriptFrom(sessionId, namespace, messageLocalId, discardedThroughSeq)
                        return { type: 'success' }
                    } catch {
                        // Fall through: the diverged marker below is the honest state.
                    }
                }
                if (!(error instanceof RpcTargetMissingError)) {
                    this.markConversationHistoryDiverged(sessionId, namespace)
                    return {
                        type: 'error',
                        hydrateFailed: true,
                        message: 'Rewind outcome is unknown; session history requires reconciliation'
                    }
                }
                return { type: 'error', message: error.message }
            } finally {
                this.clearClaudeRewindInFlight(sessionId, messageLocalId)
            }
        }

        try {
            if (rpcResult?.success !== true) {
                // The write can land while the RPC reply is still a rejection
                // (the CLI aborts the retrying write on a flush timeout but the
                // first attempt persisted). A rejection then must not delete an
                // intent that the CLI's local settlement already consumed:
                // treat it as committed and reconcile the cut idempotently.
                // (The lost-RPC catch above does the same.)
                const committedLocalId = this.committedClaudeRewindLocalId(sessionId, messageLocalId)
                if (committedLocalId) {
                    // Nothing to truncate (already cut) or the boundary is gone:
                    // the native side already dropped those turns either way.
                    try {
                        this.truncateHubTranscriptFrom(sessionId, namespace, committedLocalId, discardedThroughSeq)
                    } catch {
                        // Preserve the committed intent: the startup reconcile
                        // owns the cut once the transcript is repairable again.
                    }
                    return { type: 'success' }
                }
                this.clearUncommittedClaudeRewind(sessionId, namespace)
                return {
                    type: 'error',
                    message: rpcResult?.error ?? 'Native rewind failed',
                    ...(rpcResult?.success === false && rpcResult.code ? { code: rpcResult.code } : {})
                }
            }
        } finally {
            this.clearClaudeRewindInFlight(sessionId, messageLocalId)
        }

        try {
            this.truncateHubTranscriptFrom(sessionId, namespace, rpcResult.truncateFromLocalId ?? messageLocalId, discardedThroughSeq)
            return { type: 'success' }
        } catch (error) {
            // Native history already changed; refuse further history actions until repaired.
            this.markConversationHistoryDiverged(sessionId, namespace)
            return {
                type: 'error',
                message: error instanceof Error ? error.message : String(error),
                hydrateFailed: true
            }
        }
    }

    /**
     * Whether an OpenCode rewind of this session is still unresolved — the state
     * every history action, a stop and the sweep are held back by.
     *
     * Read from the cache, not with a `SELECT *` of the row per session: the
     * inactivity tick asks it of every session it holds back, the plan asks it of
     * every candidate, and the sweep of every candidate again — a row read each
     * time, on the hub's one thread (2026-12-11 audit, R2-03). The field is
     * hub-owned (the CLI may not write it) and every writer refreshes the cached
     * session right after the row: `rewindOpenCode` (reserved) and
     * `reportOpenCodeRewind` (prepared / unknown / rejected / committed). A
     * session the cache does not hold falls back to its row, once.
     */
    private openCodeRewindPending(sessionId: string): boolean {
        const cached = this.sessionCache.getSession(sessionId)?.metadata
        const metadata = (cached ?? this.store.sessions.getSession(sessionId)?.metadata) as Session['metadata']
        const phase = metadata?.opencodeRewind?.phase
        return phase === 'reserved' || phase === 'prepared' || phase === 'unknown'
    }

    private async rewindOpenCode(session: Session, namespace: string, localId: string): Promise<{ type: 'success' } | { type: 'error'; message: string }> {
        const current = this.store.sessions.getSession(session.id)!
        const metadata = MetadataSchema.parse(current.metadata)
        const checkpoint = metadata.opencodeHistoryCheckpoint
        const index = metadata.conversationHistoryIndexes?.[localId]
        const nativeMessageId = index === undefined ? undefined : checkpoint?.userMessageIds[index]
        if (!metadata.opencodeWorkerId || !metadata.opencodeWorkerProcess
            || metadata.opencodeWorkerProcess.workerId !== metadata.opencodeWorkerId
            || !checkpoint || !nativeMessageId || checkpoint.localPublicationPending
            || checkpoint.localMessageIds === undefined || checkpoint.sessionId !== metadata.opencodeSessionId) {
            return { type: 'error', message: 'OpenCode rewind requires a verified native boundary and worker' }
        }
        const messages = this.store.messages.getAllMessages(session.id)
        const boundary = messages.find(m => m.localId === localId && m.invokedAt != null)
        if (!boundary) return { type: 'error', message: 'History boundary is not invoked' }
        const operation: OpenCodeRewindOperation = { operationId: randomUUID(), nativeSessionId: checkpoint.sessionId,
            workerId: metadata.opencodeWorkerId, workerPid: metadata.opencodeWorkerProcess.pid, workerStartMarker: metadata.opencodeWorkerProcess.startMarker,
            requestedLocalId: localId, nativeMessageId, cutoffSeq: boundary.seq,
            sourceEpoch: this.store.messages.getMessageEpoch(session.id), sourceMaxSeq: Math.max(0, ...messages.map(m => m.seq)),
            sourceTranscriptHash: createHash('sha256').update(JSON.stringify(messages)).digest('hex'),
            reservationVersion: current.metadataVersion + 1, phase: 'reserved' }
        // Durable reservation before the first native/RPC await. No generic
        // metadata retry can reserve against a different source version.
        const reserved = this.store.sessions.updateSessionMetadata(session.id, { ...metadata, opencodeRewind: operation }, current.metadataVersion, namespace)
        if (reserved.result !== 'success') return { type: 'error', message: 'OpenCode source metadata changed before reservation' }
        this.sessionCache.refreshSession(session.id)
        try {
            await this.rpcGateway.rewindConversation(session.id, { messageLocalId: localId, opencodeRewind: operation })
        } catch { /* durable state below is authoritative, never an RPC success alone */ }
        const latest = (this.store.sessions.getSession(session.id)?.metadata as Session['metadata'])?.opencodeRewind
        if (latest?.operationId === operation.operationId && latest.phase === 'committed') return { type: 'success' }
        return { type: 'error', message: 'OpenCode rewind remains blocked pending native/Hub reconciliation' }
    }

    reportOpenCodeRewind(sessionId: string, namespace: string, report: OpenCodeRewindReport, expectedVersion: number): OpenCodeRewindOperation {
        let invalidated = false
        const operation = this.store.runInTransaction(() => {
            const current = this.store.sessions.getSession(sessionId)
            if (!current || current.namespace !== namespace) throw new Error('Session access denied')
            const metadata = MetadataSchema.parse(current.metadata)
            const op = metadata.opencodeRewind
            const incoming = report.operation
            const keys = ['operationId', 'nativeSessionId', 'workerId', 'workerPid', 'workerStartMarker', 'requestedLocalId', 'nativeMessageId',
                'cutoffSeq', 'sourceEpoch', 'sourceMaxSeq', 'reservationVersion', 'sourceTranscriptHash'] as const
            if (!op || keys.some(key => op[key] !== incoming[key]) || metadata.opencodeSessionId !== op.nativeSessionId) throw new Error('OpenCode rewind operation mismatch')
            // Check the operation tombstone BEFORE the optimistic version/cutoff.
            // An old report after a new turn cannot truncate that turn again.
            if (op.phase === 'committed') {
                if (report.phase === 'applied' && (report.sourceHash !== op.sourceHash || report.prefixHash !== op.prefixHash)) throw new Error('Committed proof mismatch')
                return op
            }
            if (op.phase === 'rejected') return op
            if (current.metadataVersion !== expectedVersion) throw new Error('OpenCode rewind metadata version changed')
            let next: OpenCodeRewindOperation = { ...op }
            let nextMetadata = metadata
            // A reserved operation has not durably authorized native mutation.
            // Keep it rejectable when preparation failed before persistence.
            if (report.phase === 'unknown') next.phase = op.phase === 'reserved' ? 'reserved' : 'unknown'
            else if (report.phase === 'rejected') {
                if (op.phase !== 'reserved' && !(report.unchanged && op.sourceHash === report.sourceHash && op.prefixHash === report.prefixHash)) {
                    throw new Error('Native mutation cannot be rejected without recovery evidence')
                }
                next.phase = 'rejected'
            } else {
                const rows = this.store.messages.getAllMessages(sessionId)
                const hubBoundary = rows.find(m => m.localId === op.requestedLocalId && m.seq === op.cutoffSeq && m.invokedAt != null)
                if (this.store.messages.getMessageEpoch(sessionId) !== op.sourceEpoch
                    || createHash('sha256').update(JSON.stringify(rows)).digest('hex') !== op.sourceTranscriptHash
                    || Math.max(0, ...rows.map(m => m.seq)) !== op.sourceMaxSeq
                    || !hubBoundary
                    || this.store.messages.getUninvokedLocalMessages(sessionId).length) throw new Error('OpenCode source transcript changed')
                if (!report.sourceHash?.match(/^[a-f0-9]{64}$/) || !report.prefixHash?.match(/^[a-f0-9]{64}$/)) throw new Error('Missing native source/prefix proof')
                if (report.phase === 'prepared') {
                    if (op.phase !== 'reserved') throw new Error('OpenCode preparation is not repeatable after mutation')
                    next = { ...op, phase: 'prepared', sourceHash: report.sourceHash, prefixHash: report.prefixHash }
                } else {
                    if (op.sourceHash !== report.sourceHash || op.prefixHash !== report.prefixHash) throw new Error('Native proof does not match the prepared operation')
                    const checkpoint = report.checkpoint
                    const source = metadata.opencodeHistoryCheckpoint
                    const boundary = source?.messageIds.indexOf(op.nativeMessageId) ?? -1
                    const expected = source?.messageIds.slice(0, boundary)
                    if (!checkpoint || boundary < 0 || checkpoint.sessionId !== op.nativeSessionId || checkpoint.localPublicationPending
                        || checkpoint.localMessageIds === undefined || JSON.stringify(checkpoint.messageIds) !== JSON.stringify(expected)
                        || JSON.stringify(checkpoint.userMessageIds) !== JSON.stringify(source!.userMessageIds.slice(0, source!.userMessageIds.indexOf(op.nativeMessageId)))) {
                        throw new Error('Retained native checkpoint does not match the requested boundary')
                    }
                    const indexes: Record<string, number> = {}
                    for (const [local, index] of Object.entries(metadata.conversationHistoryIndexes ?? {})) {
                        const target = source!.userMessageIds[index]
                        const nextIndex = checkpoint.userMessageIds.indexOf(target!)
                        if (nextIndex >= 0) indexes[local] = nextIndex
                    }
                    if (JSON.stringify(Object.entries(indexes).sort()) !== JSON.stringify(Object.entries(report.indexes ?? {}).sort())) throw new Error('Retained locator mismatch')
                    this.store.messages.truncateOpenCodeRewind(sessionId, op.cutoffSeq, hubBoundary.id)
                    next = { ...op, phase: 'committed' }
                    nextMetadata = { ...metadata, opencodeHistoryCheckpoint: checkpoint, conversationHistoryIndexes: indexes,
                        conversationHistoryPoints: Object.fromEntries(Object.keys(indexes).map(key => [key, true as const])) }
                    invalidated = true
                }
            }
            const updated = this.store.sessions.updateSessionMetadata(sessionId, { ...nextMetadata, opencodeRewind: next }, current.metadataVersion, namespace)
            if (updated.result !== 'success') throw new Error('OpenCode rewind metadata CAS failed')
            if (invalidated) {
                const todos = this.store.messages.getAllMessages(sessionId).map(m => extractTodoWriteTodosFromMessageContent(m.content)).filter(Boolean).at(-1) ?? null
                this.store.sessions.replaceSessionTodos(sessionId, todos, namespace)
            }
            return next
        })
        // Only publish after the encompassing database transaction commits.
        this.sessionCache.refreshSession(sessionId)
        if (invalidated) this.eventPublisher.emit({ type: 'messages-invalidated', sessionId, namespace, reason: 'rewind', truncateFromLocalId: operation.requestedLocalId })
        return operation
    }

    async prepareOpenCodeSessionStop(sessionId: string, pid: number, processStartMarker: string,
        preparationLease: SessionStopPreparationLease, machineId: string): Promise<'ready' | 'not_required'> {
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        const metadata = this.sessionCache.getSession(sessionId)?.metadata
        if (metadata?.machineId !== machineId) throw new Error('Session machine does not match runner')
        if (metadata?.flavor !== 'opencode') return 'not_required'
        // Only request the session RPC here. Calling archiveSession would
        // recurse into the runner's StopSession handler that is awaiting us.
        const requestPreparation = async () => this.rpcGateway.killSession(sessionId, {
            prepareOnly: true, expectedMachineId: machineId, expectedPid: pid, expectedProcessStartMarker: processStartMarker, preparationLease
        })
        let result: Awaited<ReturnType<typeof requestPreparation>>
        try {
            result = await requestPreparation()
        } catch (error) {
            // KillSession's beforeKill drain may already have completed while
            // the CLI's async cleanup closed the session socket: honor the
            // remembered drained generation for this exact target instead of
            // failing the runner's stop coordination.
            const drained = this.archiveDrainedGenerations.get(sessionId)
            if (!drained || drained.machineId !== machineId || drained.pid !== pid
                || drained.processStartMarker !== processStartMarker) throw error
            result = { pid, machineId, processStartMarker, preparationLease }
        }
        if (result.pid !== pid || result.processStartMarker !== processStartMarker || result.machineId !== machineId) {
            throw new Error('Session shutdown preparation did not confirm the target generation')
        }
        if (result.preparationLease?.id !== preparationLease.id || result.preparationLease.expiresAt !== preparationLease.expiresAt) {
            throw new Error('Session shutdown preparation did not confirm the lease')
        }
        return 'ready'
    }

    async archiveSession(sessionId: string): Promise<void> {
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        // The token goes when the archive has actually happened (the end of the session does it, below): withdrawing
        // it first left a session alive with no token of its own whenever the cleanup refused to confirm the process
        // was gone, and the archive answered 409 (2026-12-11 audit).
        const existing = this.archiveRequests.get(sessionId)
        if (existing) return existing
        const operation = this.archiveSessionOnce(sessionId)
        this.archiveRequests.set(sessionId, operation)
        try { await operation } finally {
            if (this.archiveRequests.get(sessionId) === operation) this.archiveRequests.delete(sessionId)
            this.archiveDrainedGenerations.delete(sessionId)
        }
    }

    private async archiveSessionOnce(sessionId: string): Promise<void> {
        if (this.historyActionsInFlight.has(sessionId) || this.archivedForkPending(sessionId)) {
            throw new Error('Archived fork is in progress; retry the fork to reconcile it before archiving')
        }
        this.historyActionsInFlight.add(sessionId)
        try {
            await this.archiveSessionUnlocked(sessionId)
        } finally { this.historyActionsInFlight.delete(sessionId) }
    }

    private async archiveSessionUnlocked(sessionId: string): Promise<void> {
        // Windows may need longer than the ordinary 30s RPC timeout to prove a
        // complete tree exited. All PID fallbacks share this bounded operation
        // budget; an acknowledgement timeout must never become archive success.
        const deadline = performance.now() + 90_000
        const stopRunner = async (machineId: string, id: string, processStartMarker?: string) => {
            const timeoutMs = Math.ceil(deadline - performance.now())
            if (timeoutMs <= 0) throw new ArchiveCleanupError('timeout')
            try {
                return await this.rpcGateway.stopRunnerSession(machineId, id, {
                    timeoutMs, ...(processStartMarker ? { processStartMarker } : {}),
                })
            } catch (error) {
                throw new ArchiveCleanupError(error instanceof RunnerStopRpcError && error.timedOut ? 'timeout' : 'unavailable', error)
            }
        }
        // tiann/hapi#916 / #1910: KillSession is a session-socket RPC. A missing
        // target does not prove the runner child is dead (stale registration,
        // mid-reconnect, id rotation on resume). Always fall through to the
        // machine-level StopSession RPC when we know a machineId, and refuse
        // to archive while the runner reports still_alive / unknown.
        let cliUnreachable = false
        let killPid: number | undefined
        let killProcessStartMarker: string | undefined
        try {
            const killResult = (await this.rpcGateway.killSession(sessionId)) ?? {}
            killPid = killResult.pid
            killProcessStartMarker = killResult.processStartMarker
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                cliUnreachable = true
            } else {
                throw error
            }
        }

        const sessionMeta = this.sessionCache.getSession(sessionId)?.metadata
        const machineId = sessionMeta?.codexResumePending?.machineId ?? sessionMeta?.machineId
        // Remember the drained generation so a concurrent prepare-stop can
        // still be honored after the CLI's cleanup disconnects the socket.
        if (machineId && typeof killPid === 'number' && killPid > 0
            && typeof killProcessStartMarker === 'string' && killProcessStartMarker.length > 0) {
            this.archiveDrainedGenerations.set(sessionId, { machineId, pid: killPid, processStartMarker: killProcessStartMarker })
        }
        const runnerSpawned = Boolean(sessionMeta?.codexResumePending) || sessionMeta?.startedBy === 'runner'
            || sessionMeta?.startedFromRunner === true
        if (machineId && runnerSpawned) {
            // Missing Runner acknowledgement leaves cleanup unconfirmed.
            let status = await stopRunner(machineId, sessionId)
            // KillSession acknowledges before cleanupAndExit finishes, and socket
            // loss is not exit proof. When the runner cannot find the HAPI id,
            // confirm the KillSession-reported OS pid + start marker.
            const killPidConfirmable = (
                typeof killPid === 'number'
                && killPid > 0
                && typeof killProcessStartMarker === 'string'
                && killProcessStartMarker.length > 0
            )
            if (status === 'unknown' && killPidConfirmable) {
                status = await stopRunner(machineId, `PID-${killPid}`, killProcessStartMarker)
            }
            // Estate dogfood (#1911 / Peer #1820): KillSession often supplies no
            // pid+marker when the CLI socket is already gone. If session-id stop
            // is unknown, ask the runner about metadata.hostPid as a tombstone —
            // without a start marker the runner returns already_gone only when
            // the OS pid is dead (alive → unknown; never tree-kills). Refuse
            // still_alive / unknown on that confirm.
            if (status === 'unknown' && !killPidConfirmable) {
                const hostPid = sessionMeta?.hostPid
                if (typeof hostPid === 'number' && hostPid > 0) {
                    status = await stopRunner(machineId, `PID-${hostPid}`)
                }
            }
            // Ambiguous machine-spawn keep-stub: startedBy=runner, no hostPid, still
            // tagged machine-spawn:<id>. StopSession returns unknown forever (nothing
            // tracked). There is no OS child to confirm — allow hub archive so the
            // ghost is not permanent while the runner is online (#1911 Opus Major).
            // A late-booting child that later hits reopen must not resurrect: CLI
            // bootstrapExistingSession refuses archived rows (#1911 cold-read M1).
            if (status === 'unknown') {
                const stored = this.store.sessions.getSession(sessionId)
                if (
                    stored
                    && isMachineSpawnPreallocatedStub(stored)
                    && !sessionMeta?.codexResumePending
                    && !(typeof sessionMeta?.hostPid === 'number' && sessionMeta.hostPid > 0)
                ) {
                    status = 'already_gone'
                }
            }
            if (status === 'still_alive' || status === 'unknown') {
                throw new ArchiveCleanupError('unconfirmed')
            }
        } else if (machineId && !runnerSpawned) {
            // Terminal / non-runner sessions: KillSession is the primary stop.
            // Best-effort machine StopSession when a runner is connected; do not
            // refuse archive when no runner exists (#1911 bot Major).
            try {
                await this.rpcGateway.stopRunnerSession(machineId, sessionId)
            } catch {
                // ignore — terminal archive proceeds after KillSession
            }
        }

        // KillSession cleanup writes archive metadata asynchronously; StopSession
        // may terminate the CLI mid-flush. If the row is still not archived,
        // hub-author the metadata so we do not leave lifecycleState=running.
        const lifecycleState = this.sessionCache.getSession(sessionId)?.metadata?.lifecycleState
        if (lifecycleState !== 'archived') {
            this.sessionCache.markSessionArchivedFromHub(
                sessionId,
                cliUnreachable
                    ? 'Archived from hub (CLI unreachable)'
                    : 'Archived from hub (CLI stopped before archive metadata)'
            )
            this.emitCliSessionMetadataUpdate(sessionId)
        }
        this.releaseSessionEnumerations(sessionId)
        this.handleSessionEnd({ sid: sessionId, time: Date.now() })
        // An archived session never runs again: for receipts and bots this is the same as deleted.
        this.onSessionRemoved(sessionId)
        const archivedSession = this.sessionCache.getSession(sessionId)
        if (archivedSession?.metadata?.codexResumePending) this.writeCodexResumePending(sessionId, archivedSession.namespace, undefined)
    }

    /**
     * Broadcast versioned session metadata to CLI sockets in `session:<id>`.
     * Mirrors the shape used by update-metadata handlers so ApiSessionClient
     * applies the same hub-archived detection path.
     */
    private emitCliSessionMetadataUpdate(sessionId: string): void {
        const session = this.sessionCache.getSession(sessionId)
        if (!session?.metadata) return
        if (typeof this.io.of !== 'function') return
        const update = {
            id: randomUUID(),
            seq: Date.now(),
            createdAt: Date.now(),
            body: {
                t: 'update-session' as const,
                sid: sessionId,
                metadata: { version: session.metadataVersion, value: session.metadata },
                agentState: null as null
            }
        }
        this.io.of('/cli').to(`session:${sessionId}`).emit('update', update)
    }

    /**
     * Apply the post-migration metadata flip in hapi.db:
     *   - metadata.cursorSessionProtocol = 'acp'
     *   - session.model = lastUsedModel (if provided)
     *
     * Returns 'success' on a clean write, 'version-mismatch' if the metadata
     * version moved underneath us (caller retries) or 'not-found' if the row
     * is gone.
     *
     * Used by CursorLegacyMigrator after the on-disk transplant + verify
     * succeeds. Kept on the engine (not on the migrator) so that all hapi.db
     * writes funnel through the existing cache-refresh path.
     */
    flipCursorSessionProtocolToAcp(
        sessionId: string,
        namespace: string,
        lastUsedModel: string | null
    ): { result: 'success' | 'version-mismatch' | 'not-found' | 'session-active' } {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const latest = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!latest?.metadata) {
                return { result: 'not-found' }
            }
            // Combined SSE-event payload contract (UX A++): clear the
            // `cursorMigrationState='in_progress'` flag in the SAME metadata
            // write that flips `cursorSessionProtocol` to 'acp'. The web
            // banner keys off `cursorMigrationState`, so a single SSE
            // session-updated event swaps both atomically — banner gone,
            // protocol flipped — preventing a flicker window where the
            // banner has already disappeared but the chat hasn't re-rendered
            // to the ACP transport yet.
            const carriedMigrationState = latest.metadata.cursorMigrationState
            // Atomic active-check inside the same synchronous flip op so
            // that a resume cannot land between the migrator's recheck
            // and the actual DB update. Bun is single-threaded — once
            // we've read `latest` and the row is inactive, no other JS
            // can mutate active=true until this method returns. Codex
            // review #34 P1 v2: the migrator's recheck is best-effort;
            // this is the authoritative gate.
            //
            // Codex review #34 P2 v5: only block on `active === true`,
            // NOT on lifecycleState === 'running'. After a force-archive
            // flow archiveSession() synchronously sets active=false but
            // the cleanup metadata write that flips lifecycleState
            // 'running' → 'archived' may still be in-flight, and that
            // is OUR archive completing, not a resume race. The active
            // flag is the authoritative live-runner signal.
            if (latest.active === true) {
                return { result: 'session-active' }
            }
            // Codex review #34 P2 v7: ALSO clear a stale lifecycleState
            // value if it still says 'running'. The migrator now skips
            // archiveSession() for stale-running rows (active=false but
            // lifecycle=running with --force-archive-running) because
            // there's no live runner to archive. Without this fixup,
            // successfully migrated stale rows would retain lifecycle=
            // running forever and any downstream code that filters by
            // lifecycleState (not the cache active flag) would keep
            // treating archived ACP sessions as live.
            // tiann/hapi#1820: 'idle' is the same stale-live case as 'running'
            // once the row is inactive, so clear it the same way.
            const oldLifecycle = typeof latest.metadata.lifecycleState === 'string' ? latest.metadata.lifecycleState : undefined
            const nextMetadata: typeof latest.metadata = {
                ...latest.metadata,
                cursorSessionProtocol: 'acp' as const,
                ...(isLiveLifecycleState(oldLifecycle) ? { lifecycleState: 'archived' as const } : {})
            }
            // Drop the migration-in-progress flag in the same write (see
            // header comment). Safe whether or not it was set.
            if (carriedMigrationState !== undefined) {
                delete nextMetadata.cursorMigrationState
            }
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                nextMetadata,
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'version-mismatch') {
                this.sessionCache.refreshSession(sessionId)
                continue
            }
            if (result.result !== 'success') {
                return { result: 'not-found' }
            }
            this.sessionCache.refreshSession(sessionId)
            if (lastUsedModel && lastUsedModel.trim().length > 0) {
                this.store.sessions.setSessionModel(sessionId, lastUsedModel.trim(), namespace, { touchUpdatedAt: false })
                this.sessionCache.refreshSession(sessionId)
            }
            return { result: 'success' }
        }
        return { result: 'version-mismatch' }
    }

    /**
     * Migrate a single legacy cursor session to ACP. Hub-side; runs on the
     * operator's machine (the hub host); see tiann/hapi#824 design.
     * Returns a structured outcome (ok or refusal); does not throw.
     */
    async migrateLegacyCursorSession(
        sessionId: string,
        namespace: string,
        request: CursorMigrateToAcpRequest
    ): Promise<CursorMigrateOutcome> {
        const session = this.sessionCache.getSessionByNamespace(sessionId, namespace)
            ?? this.sessionCache.refreshSession(sessionId)
        if (!session) {
            return { ok: false, sessionId, reason: 'internal_error', message: 'session not found in namespace', durationMs: 0 }
        }
        const migrator = this.buildMigratorForRequest(request)
        return migrator.migrateOne(session, {
            keepSource: request.keepSource,
            forceArchiveRunning: request.forceArchiveRunning,
            skipVerify: request.skipVerify
        })
    }

    private buildMigratorForRequest(_request: CursorMigrateToAcpRequest): CursorLegacyMigrator {
        const migratorOpts: CursorLegacyMigratorOptions = {}
        return new CursorLegacyMigrator(migratorOpts, {
            archiveSession: async (sessionId) => {
                await this.archiveSession(sessionId)
            },
            // NOTE: no awaitSessionInactive injection — handleSessionEnd()
            // synchronously sets cache.active=false inside archiveSession,
            // so any cache-based poll would return immediately and provide
            // false reassurance. The migrator now relies on
            // awaitLockRelease's minimum-dwell + SQLite busy-probe +
            // size-stability combination instead. Codex review #34 P1 v3.
            getCurrentSession: (sessionId, namespace) => {
                const s = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                if (!s) return null
                return {
                    active: s.active === true,
                    lifecycleState: typeof s.metadata?.lifecycleState === 'string' ? s.metadata.lifecycleState : undefined,
                    cursorSessionProtocol: typeof s.metadata?.cursorSessionProtocol === 'string' ? s.metadata.cursorSessionProtocol : undefined
                }
            },
            updateSessionAfterMigrate: (sessionId, namespace, lastUsedModel) => {
                const result = this.flipCursorSessionProtocolToAcp(sessionId, namespace, lastUsedModel)
                if (result.result === 'success') return { ok: true }
                if (result.result === 'session-active') return { ok: false, reason: 'session_active' as const }
                return { ok: false, reason: 'version_mismatch_or_missing' as const }
            },
            // tiann/hapi#872: size sanity check needs to compare HAPI's known
            // message history against the candidate legacy store's blob
            // count. The store-handle stays on the engine; we only thread
            // the count through so the migrator stays free of a direct
            // hub.Store dependency.
            getHapiMessageCount: (sessionId, _namespace) => {
                try {
                    return this.store.messages.countMessages(sessionId)
                } catch (err) {
                    // tiann/hapi#873 cold review: a silent 0 here trips
                    // the migrator's "skip sanity" branch and chronically
                    // disables the floor. Warn so a broken countMessages
                    // (lock contention pattern, schema drift) is visible
                    // in journalctl.
                    console.warn('[auto-migrate] countMessages threw; size sanity skipped', {
                        sessionId,
                        err: err instanceof Error ? err.message : String(err)
                    })
                    return 0
                }
            }
        })
    }

    private async validateSharedChild(source: Session, id: string, nativeId?: string): Promise<Session | null> {
        if (!source.metadata?.capabilities?.concurrentClients || id === source.id) return null
        const deadline = Date.now() + 5_000
        do {
            const child = this.sessionCache.refreshSession(id)
            if (child && child.namespace === source.namespace
                && child.metadata?.machineId === source.metadata.machineId
                && child.metadata?.hostPid === source.metadata.hostPid
                && child.metadata?.capabilities?.concurrentClients
                && child.metadata.codexSessionId && (!nativeId || child.metadata.codexSessionId === nativeId)) return child
            await new Promise(resolve => setTimeout(resolve, 50))
        } while (Date.now() < deadline)
        return null
    }

    async clearConversation(sessionId: string, namespace: string): Promise<{ sessionId: string }> {
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok || !access.session.active || !access.session.metadata?.capabilities?.concurrentClients) {
            throw new Error('Clear requires an active shared session')
        }
        const result = await this.rpcGateway.clearConversation(access.sessionId)
        const child = await this.validateSharedChild(access.session, result.sessionId)
        if (!child) throw new Error('Invalid shared-runtime clear binding')
        // No superseded-session redirect: only the initiating client navigates.
        return { sessionId: child.id }
    }

    async implementCodexPlan(sessionId: string, namespace: string, planId: string): Promise<ImplementCodexPlanResult> {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok || !access.session.active || access.session.metadata?.flavor !== 'codex'
            || !access.session.metadata.capabilities?.concurrentClients) {
            return { ok: false, code: 'unavailable', error: 'Plan implementation requires an active shared Codex session' }
        }
        // CLI validates native history and deduplicates already accepted actions.
        // A stale Hub plan id must not prevent a safe retry of a lost RPC reply.
        return await this.rpcGateway.implementCodexPlan(access.sessionId, planId)
    }

    async switchSession(sessionId: string, to: 'remote' | 'local'): Promise<void> {
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        if (this.getSession(sessionId)?.metadata?.capabilities?.concurrentClients) throw new Error('control_mode_not_applicable')
        if (this.historyActionsInFlight.has(sessionId)) {
            throw new Error('Conversation history action already in progress')
        }
        await this.rpcGateway.switchSession(sessionId, to)
    }

    async renameSession(sessionId: string, name: string | null | undefined, titleLocked?: boolean): Promise<void> {
        await this.sessionCache.renameSession(sessionId, name, titleLocked)
    }

    async setSessionExternalRefs(sessionId: string, externalRefs: ExternalRef[]): Promise<void> {
        await this.sessionCache.setSessionExternalRefs(sessionId, externalRefs)
    }

    async mutateSessionExternalRefs(
        sessionId: string,
        mutate: (current: ExternalRef[]) => ExternalRef[]
    ): Promise<ExternalRef[]> {
        return await this.sessionCache.mutateSessionExternalRefs(sessionId, mutate)
    }

    /** Whether a translation provider is configured (drives the web toggle's visibility). */
    isInputTranslationAvailable(): boolean {
        return this.inputTranslationService.available
    }

    async setSessionTranslateInput(sessionId: string, enabled: boolean): Promise<void> {
        if (enabled && !this.inputTranslationService.available) {
            throw new Error('Input translation is not configured on this hub')
        }
        await this.sessionCache.setSessionTranslateInput(sessionId, enabled)
    }

    async suggestSessionTitle(sessionId: string): Promise<string> {
        return await this.titleSuggestionService.suggestTitle(sessionId)
    }

    async updateSessionSummary(sessionId: string, text: string, titleLocked?: boolean): Promise<void> {
        await this.sessionCache.updateSessionSummary(sessionId, text, titleLocked)
    }

    async acknowledgeModelError(sessionId: string, eventId: string): Promise<void> {
        await this.sessionCache.acknowledgeModelError(sessionId, eventId)
    }

    async markModelErrorNotified(sessionId: string, eventId: string): Promise<void> {
        await this.sessionCache.markModelErrorNotified(sessionId, eventId)
    }

    async bridgeModelError(sessionId: string, eventId: string): Promise<{ ok: boolean; reason?: string }> {
        const session = this.sessionCache.refreshSession(sessionId)
            ?? this.sessionCache.getSession(sessionId)
        if (!session) {
            throw new Error('Session not found')
        }

        const err = session.metadata?.lastModelError
        if (!err) {
            throw new Error('No model error to bridge')
        }
        if (err.eventId !== eventId) {
            throw new Error('Model error changed; refresh before bridging.')
        }
        if (!err.transient) {
            throw new Error('Model error is not transient')
        }
        if (err.bridgedForEventId === err.eventId) {
            throw new Error('Model error was already bridged')
        }
        if (err.retriedAndFailed) {
            throw new Error('Bridge already failed for this error')
        }
        if (err.supersededByUserTurn) {
            throw new Error('Model error was superseded by a newer turn')
        }
        if (err.bridgeable === false) {
            throw new Error('Model error is not bridgeable')
        }

        // Do not mark bridgedForEventId here — CLI persists recovery only after
        // the bridge prompt actually succeeds.
        return await this.rpcGateway.bridgeModelError(sessionId, {
            eventId: err.eventId,
            atTs: err.atTs,
            kind: err.kind,
            rawSnippet: err.rawSnippet,
            lastUserMessage: err.lastUserMessage,
            priorAssistantClaimsDone: err.priorAssistantClaimsDone,
            transient: err.transient,
            bridgedForEventId: err.bridgedForEventId,
            retriedAndFailed: err.retriedAndFailed,
            supersededByUserTurn: err.supersededByUserTurn,
            bridgeable: err.bridgeable
        })
    }

    async deleteSession(sessionId: string): Promise<void> {
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        if (this.sessionCache.getSession(sessionId)?.metadata?.codexResumePending) throw new Error('Codex resume startup is unconfirmed; archive to confirm termination before deleting')
        if (this.historyActionsInFlight.has(sessionId) || this.archivedForkPending(sessionId)) {
            throw new Error('Archived fork is pending; reconcile it before deleting the source')
        }
        await this.sessionCache.deleteSession(sessionId)
        this.modelRelay?.revokeSession(sessionId)
        this.titleTurnCompletedIds.delete(sessionId)
        this.automaticTitleSuggestionService.forgetSession(sessionId)
        this.releaseSessionEnumerations(sessionId)
        this.onSessionRemoved(sessionId)
    }

    async applySessionConfig(
        sessionId: string,
        config: {
            permissionMode?: PermissionMode
            model?: { provider: string; modelId: string } | string | null
            modelReasoningEffort?: string | null
            effort?: string | null
            serviceTier?: string | null
            collaborationMode?: CodexCollaborationMode
            copilotAgentMode?: CopilotAgentMode
            autoBridgeTransientModelErrors?: boolean
        },
        /** Set by callers that are not a model pick from the catalog. */
        extra?: { launch?: ModelLaunchPlan; respawn?: boolean }
    ): Promise<void> {
        let session = this.sessionCache.getSession(sessionId)
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        const inflightRecycle = this.inFlightDshRecycles.get(sessionId)
        if (inflightRecycle) {
            await inflightRecycle.catch(() => false)
            session = this.sessionCache.getSession(sessionId)
        }
        // A restart ends this session's process and opens it again: a pick that arrived in that window is put on the
        // process that comes, not on the one going away (2026-12-11 audit).
        const inflightRestart = this.restartInFlight?.get(sessionId)
        if (inflightRestart) {
            await inflightRestart.catch(() => undefined)
            session = this.sessionCache.getSession(sessionId) ?? session
        }
        // A model picked for a dsh session that still runs in a process of an earlier build, on a machine whose runner
        // writes its own routes back beside the catalog's: the session is opened again on the installed build first —
        // that process is short of models and the next one is not — and the pick is for the process that comes.
        if (config.model !== undefined && config.model !== null && session && this.dshProcessIsIdle(session) && await this.earlierDshProcess(sessionId)) {
            // A recycle that started while this pick was being planned is the one that ends the process: the pick waits
            // for it and is then put on the process that came, rather than being dropped with the plan it was made for.
            const joined = this.inFlightDshRecycles.has(sessionId)
            const forTheNext = await this.planCatalogModelSwitch(sessionId, session, config, true)
            // Registered as the sweep's is: a message or another pick waits for the process that comes instead of racing the teardown.
            const again = await this.reopenEarlierDshProcess(session, () => {
                // The pick is the session's, for the process that comes — which is started on it now (or, if it does not
                // come back, at the next reopen).
                this.sessionCache.applySessionConfig(sessionId, typeof forTheNext?.model === 'string' ? { ...config, model: forTheNext.model } : config)
                if (forTheNext) this.noteModelSwitch(sessionId, forTheNext)
                this.releaseSessionModelCatalog(sessionId, config)
            })
            if (again && !joined) return
            if (again) session = this.sessionCache.getSession(sessionId) ?? session
        }
        // A model picked from the hub's catalog names a gateway. The session's
        // agent is told to run on it first; a pick this machine cannot use is refused.
        const planned = await this.planCatalogModelSwitch(sessionId, session, config)
        if (typeof planned?.model === 'string') {
            config = { ...config, model: planned.model }
        }
        const launch = extra?.launch ?? planned?.launch
        const respawn = extra?.respawn === true || planned?.launch !== undefined
        if (!session?.active) {
            // For inactive sessions, update the in-memory cache directly without
            // an RPC call — the CLI is not running yet. The updated value will be
            // passed to the spawned process when the session is resumed.
            this.sessionCache.applySessionConfig(sessionId, config)
            if (planned) this.noteModelSwitch(sessionId, planned)
            this.releaseSessionModelCatalog(sessionId, config)
            return
        }

        const result = await this.rpcGateway.requestSessionConfig(
            sessionId,
            config,
            launch ? { launch, respawn } : undefined
        ) as Record<string, unknown>
        if (!result || typeof result !== 'object') {
            throw new Error('Invalid response from session config RPC')
        }
        const obj = result as {
            error?: string
            applied?: {
                permissionMode?: Session['permissionMode']
                model?: Session['model']
                modelReasoningEffort?: Session['modelReasoningEffort']
                effort?: Session['effort']
                serviceTier?: Session['serviceTier']
                collaborationMode?: Session['collaborationMode']
                copilotAgentMode?: Session['copilotAgentMode']
            }
        }
        if (typeof obj.error === 'string' && obj.error.trim().length > 0) {
            throw new Error(obj.error)
        }
        const applied = obj.applied
        if (!applied || typeof applied !== 'object') {
            throw new Error(`Missing applied session config, got: ${JSON.stringify(result)}`)
        }

        const requestedKeys = Object.keys(config) as Array<keyof typeof config>
        for (const key of requestedKeys) {
            if (!(key in applied)) {
                throw new Error(`Session did not apply ${key}`)
            }
        }

        this.sessionCache.applySessionConfig(sessionId, applied)
        if (planned) this.noteModelSwitch(sessionId, planned)
        this.releaseSessionModelCatalog(sessionId, config)
    }

    /**
     * A running session that reaches other machines' gateways through the
     * hub's entry, and whose token the hub no longer has: its process is given
     * the plan for the model it is on once more — the token in it is new, and
     * the process takes it as it takes a model switch, without changing the
     * model. Nothing is done for a session whose plan needs no token (its
     * gateway is on its own machine), and when the plan cannot be given, the
     * prompt goes out as it would have: a token that is not there fails no
     * worse for one line in the log.
     */
    private async renewRelayPlan(sessionId: string): Promise<void> {
        const outcome = await this.pushCurrentPlan(sessionId, true)
        if (outcome === 'refused') {
            console.warn(`[MODEL CATALOG] session ${sessionId} has no token any more and its process could not be given a new plan; the prompt goes out as it is, and the new plan is tried again on the next`)
            return
        }
        // Neither of these is silence: the session's calls go on refused until it is reopened.
        const session = this.sessionCache.getSession(sessionId)
        if (outcome === 'moved') {
            console.warn(`[MODEL CATALOG] session ${sessionId} has no token any more, and the plan of now is for another model or another gateway; the session keeps what it has until it is reopened`)
        } else if (outcome === 'no-plan' && session?.metadata?.modelPlanStale === undefined && this.calledThroughTheEntry(sessionId)) {
            this.sessionCache.setModelPlanStale(sessionId, { reasonCode: 'gateway-changed', at: Date.now() })
            console.warn(`[MODEL CATALOG] session ${sessionId} called through the hub's entry and has no token any more; no plan through the entry can be given to it now — what it runs on is from before, and it takes a reopen`)
        }
    }

    /** Whether the session's process made calls through the hub's entry (the relay's record of calls has them). */
    private calledThroughTheEntry(sessionId: string): boolean {
        return Boolean(this.modelRelay?.recentCalls(500).some((row) => row.sessionId === sessionId && row.gateway))
    }

    /**
     * The gateway a session's row does not say: from what the hub's relay
     * keeps of the session — its tokens are each for a list of gateways, and
     * the record of its calls says the gateway of each. A row from before the
     * hub wrote gateways on rows (or one whose gateway was never put down) is
     * otherwise planned by its model's name alone, which takes a same-name
     * model to the machine's own gateway.
     *
     * The record cannot tell a session still on the other machine's model
     * from one that was on it and was switched back. For Claude, when the
     * machine's own gateway lists a model of that name, nothing is put down
     * (`withheld`: the row is left as it is, and the plan of now is the own
     * gateway's — nothing through the entry, no call refused). A dsh row
     * names its route already: the gateway is put down only when that route
     * is the catalog's route of the gateway the record names — not when the
     * row is on one of the machine's own routes, or on another gateway's.
     * One gateway, when the catalog knows exactly one of them for the agent;
     * otherwise nothing.
     */
    private gatewayFromRelay(session: Session, status: ModelCatalogStatusResponse | null): { gateway: string } | { withheld: string; quiet: boolean } | null {
        const relay = this.modelRelay
        const agent = session.metadata?.flavor
        const sessionId = session.id
        if (!relay || !status?.catalog || (agent !== 'claude' && agent !== 'dsh')) return null
        const sources = status.catalog.sources
        if (sources.length === 0) return null
        const prefix = `${agent}:`
        const fromTokens = relay.gatewaysOf(sessionId).filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length))
        const fromCalls = relay.recentCalls(500).filter((row) => row.sessionId === sessionId && row.gateway).map((row) => row.gateway)
        const catalog = { sources } as ModelCatalog
        const known = [...new Set([...fromTokens, ...fromCalls].map((id) => canonicalGatewayId(catalog, id)))]
            .filter((id) => sources.some((source) => source.id === id && source[agent]))
        if (known.length !== 1) return null
        const gateway = known[0]!
        if (agent === 'dsh') {
            // The row's value names a route. Only the catalog's route of the gateway the record names says the session is on that gateway.
            const parsed = typeof session.model === 'string' ? parseDshModelValue(session.model) : null
            const routeGateway = parsed ? sourceIdOfCatalogRoute(parsed.route) : null
            const namesIt = routeGateway !== null && canonicalGatewayId(catalog, routeGateway) === gateway
            // Quiet: a dsh row on the machine's own route with a token for a mounted route is the ordinary state, not something to say.
            return namesIt ? { gateway } : { withheld: gateway, quiet: true }
        }
        const model = typeof session.model === 'string' && session.model.trim() ? stripClaude1mSuffix(session.model) : undefined
        const ownId = status.machines.find((machine) => machine.machineId === session.metadata?.machineId)?.holds?.claude
        const ownListsIt = ownId !== undefined && ownId !== null && model !== undefined
            && status.catalog.models.some((row) => row.sourceId === ownId && row.agents.includes('claude') && (row.model === model || row.claudeModel === model))
        return ownListsIt ? { withheld: gateway, quiet: false } : { gateway }
    }

    /**
     * Put the gateway on the rows that have none and whose tokens say one
     * (a Claude token is for the one gateway the session was calling). Done
     * as the hub starts, before the sweep drops tokens nobody used; a token
     * swept before that leaves the record of calls, which the renewal of a
     * swept token reads instead. How many rows were filled.
     */
    async backfillGatewaysFromRelay(): Promise<number> {
        const relay = this.modelRelay
        if (!relay) return 0
        await this.modelCatalog.ensureLoaded().catch(() => undefined)
        const status = await this.modelCatalog.status().catch(() => null)
        let filled = 0
        for (const sessionId of relay.sessionsWithTokens()) {
            const session = this.sessionCache.getSession(sessionId)
            if (!session || session.metadata?.modelSourceId) continue
            const flavor = session.metadata?.flavor
            if (flavor !== 'claude' && flavor !== 'dsh') continue
            // A dsh token is for every route the session may switch to: one gateway only when the catalog has exactly one other.
            const found = this.gatewayFromRelay(session, status)
            if (!found) continue
            if ('withheld' in found) {
                if (!found.quiet) this.noteGatewayWithheld(sessionId, found.withheld)
                continue
            }
            this.sessionCache.setModelSourceId(sessionId, found.gateway)
            this.noteGatewayFromRelay(sessionId, found.gateway)
            filled += 1
        }
        return filled
    }

    /** The gateway put on a row that has none, from the relay's record; nothing when the row has one or the record does not say. */
    private async noteGatewayFromRelayIfNone(sessionId: string): Promise<void> {
        const session = this.sessionCache.getSession(sessionId)
        if (!session || session.metadata?.modelSourceId) return
        const agent = session.metadata?.flavor
        if (agent !== 'claude' && agent !== 'dsh') return
        const found = this.gatewayFromRelay(session, await this.modelCatalog.status().catch(() => null))
        if (!found) return
        if ('withheld' in found) {
            if (!found.quiet) this.noteGatewayWithheld(sessionId, found.withheld)
            return
        }
        this.sessionCache.setModelSourceId(sessionId, found.gateway)
        this.noteGatewayFromRelay(sessionId, found.gateway)
    }

    private noteGatewayFromRelay(sessionId: string, gateway: string): void {
        console.warn(`[MODEL CATALOG] session ${sessionId} had no gateway on its row; it is put down as gateway ${gateway}, the one the hub's relay knows the session was calling`)
    }

    private noteGatewayWithheld(sessionId: string, gateway: string): void {
        console.warn(`[MODEL CATALOG] session ${sessionId} has no gateway on its row, and the hub's relay would say gateway ${gateway}; the machine's own gateway lists a model of that name too, and the record cannot tell a session still there from one switched back — the row is left as it is`)
    }

    /**
     * Give a running session's process the catalog's plan for the model the
     * session is on, once more — as a model switch gives it one, without
     * changing the model: the wrapper takes the plan in place (the Claude
     * proxy's upstream, each dsh route's address and key). What came of it:
     * `pushed`; `no-process` (no running process that can take a plan);
     * `no-plan` (nothing to give: the catalog does not answer, the plan needs
     * no gateway, or — with `forToken` — none through the hub's entry);
     * `not-its-model` (the session runs on a replacement for its own model,
     * and the plan is for that replacement: left alone, nothing said);
     * `own-gateway` (asked for a token, and the session's model is on the
     * machine's own gateway: nothing to renew, nothing said);
     * `moved` (the plan would start the session on another model, keep it on
     * a gateway out of reach, or put it on another gateway than the one it is
     * on: a running session is not moved by this); `refused` (the process did
     * not take it).
     *
     * A plan that goes through the hub's entry carries a token the catalog's
     * service asks the relay for before the plan is answered. When the hub
     * held none before and nothing took the plan, that token is withdrawn:
     * the hub must not be left holding one the process does not have, or the
     * next prompt would find it and renew nothing (every call refused). Only
     * a plan the process took counts as renewed.
     */
    private async pushCurrentPlan(sessionId: string, forToken: boolean): Promise<'pushed' | 'no-process' | 'no-plan' | 'not-its-model' | 'own-gateway' | 'moved' | 'refused'> {
        let session = this.sessionCache.getSession(sessionId)
        const machineId = session?.metadata?.machineId
        const agent = session?.metadata?.flavor ?? 'claude'
        if (!session?.active || !machineId || (agent !== 'claude' && agent !== 'dsh')) return 'no-process'
        if (session.metadata?.capabilities?.modelRelay !== true) return 'no-process'
        const hadToken = this.modelRelay?.touch(sessionId) ?? false
        const status = await this.modelCatalog.status().catch(() => null)
        const sources = status?.catalog?.sources ?? []
        // A row that says no gateway (from before the hub wrote them): the relay's record of the session's tokens and
        // calls says which one it was calling — put down before the plan is asked for, so that the plan is for that gateway.
        if (!session.metadata?.modelSourceId) {
            const found = this.gatewayFromRelay(session, status)
            if (found && 'gateway' in found) {
                this.sessionCache.setModelSourceId(sessionId, found.gateway)
                this.noteGatewayFromRelay(sessionId, found.gateway)
                session = this.sessionCache.getSession(sessionId) ?? session
            } else if (found && forToken && !found.quiet && session.metadata?.modelPlanStale === undefined) {
                // Said once, with the note the renewal writes when no plan through the entry comes of it.
                this.noteGatewayWithheld(sessionId, found.withheld)
            }
        }
        // The gateway the session recorded was read again under another id (or the catalog was switched off and read
        // again): the session is pointed at the one its machine holds now, as the catalog change does, so that the
        // plan is for the gateway the session is on.
        const recordedBefore = session.metadata?.modelSourceId ?? null
        const movedNow = recordedBefore ? await this.gatewayMovedToNow(recordedBefore, agent) : null
        if (recordedBefore && movedNow) {
            this.sessionCache.setModelSourceId(sessionId, movedNow)
            session = this.sessionCache.getSession(sessionId) ?? session
        }
        const plan = await this.modelCatalog.planFor({ machineId, agent, model: session.model ?? null, sessionId, purpose: 'spawn' })
        const notPushed = (outcome: 'no-plan' | 'not-its-model' | 'own-gateway' | 'moved' | 'refused'): 'no-plan' | 'not-its-model' | 'own-gateway' | 'moved' | 'refused' => {
            const token = plan?.launch?.relay?.token
            if (!hadToken && token !== undefined && this.tokensDelivered.get(sessionId) !== token) this.modelRelay?.revokeSession(sessionId)
            return outcome
        }
        // The plan names the session's model another way — the same model, under the pointed fixed route, on a machine
        // whose routes another tool wrote (the session's route of the catalog stays mounted beside it for the resume):
        // the session is switched to that name, as any model switch is, so that its process runs it where the
        // machine's own routes stay beside it.
        if (agent === 'dsh' && plan?.launch && !plan.fallback && !plan.unavailable && !plan.targetUnavailable && typeof plan.model === 'string' && typeof session.model === 'string'
            && plan.model !== session.model && namesTheSameModel(plan.model, session.model)) {
            try {
                await this.applySessionConfig(sessionId, { model: plan.model })
                return 'pushed'
            } catch (error) {
                console.warn(`[MODEL CATALOG] session ${sessionId}: its process could not be given the model under the name it runs by here (${error instanceof Error ? error.message : String(error)})`)
                return notPushed('refused')
            }
        }
        if (!plan?.launch) return notPushed('no-plan')
        if (plan.fallback || plan.unavailable || plan.targetUnavailable) return notPushed('moved')
        if (forToken && !plan.launch.relay) return notPushed('no-plan')
        // A dsh session on one of its machine's own routes runs on that route, not through the entry: its token (for the
        // routes mounted alongside) is not worth renewing — nothing is pushed, and nothing is said.
        if (forToken && plan.ownGateway) return notPushed('own-gateway')
        const note = session.metadata?.modelFallback
        const plannedModel = plan.model ?? plan.launch.claude?.env.ANTHROPIC_MODEL ?? undefined
        // The session runs on a replacement for its own model (a model of the machine's own gateway), and this plan is
        // for that replacement: the change does not reach what the process runs on. Pushing would move the row to the
        // replacement's gateway and erase the note that keeps the session's own model for the next reopen.
        if (!forToken && note && plannedModel !== undefined && !namesTheSameModel(plannedModel, note.from)) return notPushed('not-its-model')
        // The plan is for the gateway the session is on, as the catalog names it now — not for another one that has a
        // model of that name. Unless the catalog knows nothing of the recorded one: it is gone (read again under an id
        // the hub no longer remembers, in a hub that has since restarted), and what the plan names is what there is.
        const recorded = session.metadata?.modelSourceId ?? null
        const recordedGone = recorded !== null && canonicalGatewayId({ sources } as ModelCatalog, recorded) === recorded && !sources.some((source) => source.id === recorded)
        if (recorded && plan.sourceId && plan.sourceId !== recorded && !recordedGone && !(await this.sameGateway(recorded, plan.sourceId, sources))) return notPushed('moved')
        try {
            await this.rpcGateway.requestSessionConfig(sessionId, {}, { launch: plan.launch })
        } catch (error) {
            if (forToken) console.warn(`[MODEL CATALOG] session ${sessionId}: its process could not be given the new plan (${error instanceof Error ? error.message : String(error)})`)
            return notPushed('refused')
        }
        if (plan.launch.relay?.token !== undefined) this.tokensDelivered.set(sessionId, plan.launch.relay.token)
        if (plan.sourceId) this.sessionCache.setModelSourceId(sessionId, plan.sourceId)
        if (note) {
            if (agent === 'claude' && plannedModel !== undefined && namesTheSameModel(plannedModel, note.from)) {
                // The Claude wrapper restarts Claude Code on this plan: the process runs the session's own model again.
                this.sessionCache.setModelFallback(sessionId, null)
            } else if (typeof plan.model === 'string' && plan.model !== note.from && namesTheSameModel(plan.model, note.from)) {
                // dsh: the launch mounts the routes and the process goes on running the replacement; the note stays, naming the model's route as it is now.
                this.sessionCache.setModelFallback(sessionId, { ...note, from: plan.model })
            }
        }
        // The process took the plan of now: nothing about what it runs on is from before a change any more.
        this.sessionCache.setModelPlanStale(sessionId, null)
        return 'pushed'
    }

    /**
     * The gateway a session's recorded one is now, when that one is gone
     * from the catalog or left with no machine holding its key, and exactly
     * one other gateway is held by a machine that held the recorded one's —
     * the gateway read again at another address, or under a new id after the
     * catalog was switched off and read again. Null when the recorded one is
     * current, or when it is not one gateway's move.
     */
    private async gatewayMovedToNow(recorded: string, agent: 'claude' | 'dsh'): Promise<string | null> {
        const former = (this.gatewayHolders.get(recorded) ?? '').split(',').filter(Boolean)
        if (former.length === 0) return null
        const status = await this.modelCatalog.status().catch(() => null)
        const sources = status?.catalog?.sources ?? []
        // The catalog says which gateway took the recorded one over (it keeps the old id as a former one of it): that one, whatever is held where.
        const named = status?.catalog ? canonicalGatewayId({ sources: status.catalog.sources } as ModelCatalog, recorded, agent) : recorded
        if (named !== recorded) return named
        const current = sources.find((source) => source.id === recorded)
        if (current) {
            const holds = (machineId: string): boolean => {
                const held = status?.machines.find((machine) => machine.machineId === machineId)?.holds
                return agent === 'claude' ? held?.claude === recorded : Boolean(held?.dsh.includes(recorded))
            }
            if (status?.machines.some((machine) => holds(machine.machineId))) return null
        }
        const heldBy = (sourceId: string, machineId: string): boolean => {
            const held = status?.machines.find((machine) => machine.machineId === machineId)?.holds
            return agent === 'claude' ? held?.claude === sourceId : Boolean(held?.dsh.includes(sourceId))
        }
        const moved = sources.filter((source) => source.id !== recorded && source[agent] && former.some((holder) => heldBy(source.id, holder)))
        return moved.length === 1 ? moved[0]!.id : null
    }

    /**
     * Whether two gateway ids name one gateway: the same id; one the catalog
     * merged away (`formerIds`); or the gateway the catalog read again under a
     * new id after it was switched off — the same address, where it is not one
     * two machines can share (a loopback address is each machine's own).
     */
    private async sameGateway(one: string, other: string, sources: ModelCatalogSource[] = []): Promise<boolean> {
        if (one === other) return true
        if (sources.length === 0) sources = (await this.modelCatalog.status().catch(() => null))?.catalog?.sources ?? []
        const catalog = { sources } as ModelCatalog
        if (canonicalGatewayId(catalog, one) === canonicalGatewayId(catalog, other)) return true
        const addressOf = (id: string): string | undefined => this.gatewayAddresses.get(id) ?? sources.find((source) => source.id === id)?.baseUrl
        const a = addressOf(one)
        const b = addressOf(other)
        return a !== undefined && a === b && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(a)
    }

    /**
     * A model was picked for the session and its process took the plan: it
     * says which gateway that model is on; nothing stands in for the model,
     * and what the process runs on is the catalog's answer of now.
     */
    private noteModelSwitch(sessionId: string, planned: { sourceId: string | null }): void {
        this.sessionCache.setModelSourceId(sessionId, planned.sourceId)
        this.sessionCache.setModelFallback(sessionId, null)
        this.sessionCache.setModelPlanStale(sessionId, null)
    }

    /** How long a model pick waits for a session's process to say what it can do, when the session is active and it has not said yet. */
    private static readonly CAPABILITY_WAIT_MS = 4000

    /**
     * The metadata of the session by the time its process has said what it
     * can do. A session that is not active, or whose process has said it
     * already (also when what it said is that it cannot), is answered at
     * once; otherwise the record is read again for a few seconds, and what
     * there is at the end is returned.
     */
    private async sessionCapabilities(session: Session | undefined): Promise<Session['metadata'] | undefined> {
        if (!session?.active) return session?.metadata
        const settled = (metadata: Session['metadata'] | undefined): boolean => this.plannedProcesses.has(session.id)
            // Started from a plan: what is waited for is the two flags of the catalog, which come in a second write — not "some capabilities".
            ? metadata?.capabilities?.modelCatalogLaunch !== undefined
            // Started without one: its process speaks once; whatever it said is the answer.
            : metadata?.capabilities !== undefined
        if (settled(session.metadata)) return session.metadata
        const startedAt = Date.now()
        while (Date.now() - startedAt < SyncEngine.CAPABILITY_WAIT_MS) {
            await new Promise<void>((resolve) => setTimeout(resolve, 100))
            const current = this.sessionCache.getSession(session.id)
            if (!current?.active || settled(current.metadata)) return current?.metadata
        }
        return this.sessionCache.getSession(session.id)?.metadata
    }

    /**
     * What the hub's model catalog says about moving this session to
     * `config.model`: the agent's own model string for it, what its process
     * must be started with, and the gateway it names. Null when the catalog
     * does not answer for this session's machine and agent.
     */
    private async planCatalogModelSwitch(
        sessionId: string,
        session: Session | undefined,
        config: { model?: unknown },
        /** The plan is for the process the runner is about to start (the running one is ended first): what that one could take is not asked. */
        freshProcess = false
    ): Promise<{ model?: string | null; launch?: ModelLaunchPlan; sourceId: string | null } | null> {
        const machineId = session?.metadata?.machineId
        if (config.model === undefined || !machineId) return null
        const agent = session.metadata?.flavor ?? 'claude'
        if (agent !== 'claude' && agent !== 'dsh') return null
        const plan = await this.modelCatalog.planFor({ machineId, agent, model: config.model as string | null, wasModel: session.model ?? null, sessionId, purpose: 'switch', ...(freshProcess ? { freshProcess: true } : {}) })
        if (plan?.unavailable) throw new ModelUnavailableError(plan.unavailable)
        // The catalog cannot answer (it is switched off, its service threw, or the plan did not fit the contract) and the pick names a
        // model of the catalog: refused, as a start is — the catalog's value is not handed to the process as a model name it does not know.
        if (namesACatalogModel(config.model as string, plan ?? null) && (!plan || (!plan.launch && plan.model === undefined))) {
            throw new ModelUnavailableError({ model: String(config.model ?? ''), reasonCode: 'catalog-unavailable' }, 'in this session')
        }
        if (!plan) return null
        // A session that is not running has no process whose build could matter — nothing is sent to one, and the
        // next process is started from the plan. Only a running one is asked what it can do — not one that is ended
        // before the plan is applied: the runner starts its successor from the installed build, which takes a plan.
        const running = session?.active === true && !freshProcess
        // A model of the machine's own gateway needs no plan and no relay: never waited for, never refused —
        // switched as before the catalog when the process has not said it takes a plan, or said it does not.
        if (!running || plan.ownGateway) {
            return { model: plan.model, launch: freshProcess || session.metadata?.capabilities?.modelRelay === true ? plan.launch : undefined, sourceId: plan.sourceId }
        }
        const capabilities = (await this.sessionCapabilities(session))?.capabilities
        if (capabilities?.modelRelay !== true) {
            // Why the process cannot. One the hub started from a plan and that did not say, within the wait, that
            // it can use one: the runner that started it is of a build that hands no plan over (the machine's hapi
            // needs an update) — the hub gave it one, so it is not "from before the catalog". One the hub gave no
            // plan: a runner's from before the catalog could give it such a plan, or a terminal's, started without one.
            const planned = this.plannedProcesses.has(sessionId)
            const reasonCode = planned
                ? 'machine-old-runner'
                : session?.metadata?.startedBy === 'terminal' ? 'session-started-locally' : 'session-started-before-catalog'
            throw new ModelUnavailableError({ model: plan.fallback?.from ?? String(config.model ?? ''), reasonCode }, 'in this session')
        }
        return { model: plan.model, launch: plan.launch, sourceId: plan.sourceId }
    }

    /**
     * A model change moves the session's live catalogs: dsh's session-scoped
     * list carries the CURRENT model's reasoning-effort options, so a cached
     * answer would describe the previous model for the rest of the TTL (the
     * web invalidates its query on the switch and expects a cold answer).
     * `release` takes the scope, so every `<sessionId>|…` list is dropped.
     */
    private releaseSessionModelCatalog(sessionId: string, config: { model?: unknown }): void {
        if (config.model !== undefined) {
            this.modelListCache.release(sessionId)
        }
    }

    async spawnSession(
        machineId: string,
        directory: string,
        agent: AgentFlavor = 'claude',
        model?: string,
        modelReasoningEffort?: string,
        yolo?: boolean,
        sessionType?: 'simple' | 'worktree',
        worktreeName?: string,
        resumeSessionId?: string,
        effort?: string,
        permissionMode?: PermissionMode,
        serviceTier?: string,
        existingSessionId?: string,
        collaborationMode?: CodexCollaborationMode,
        copilotAgentMode?: CopilotAgentMode,
        startingMode?: 'remote' | 'pty',
        // Required for fresh machine spawns so the runner stamps the HAPI id on
        // argv before the first webhook (#1911 Major: unreapable window).
        namespace?: string,
        /** Claude: resume the spawned child truncated to this entry uuid. */
        resumeSessionAt?: string,
        /**
         * `reservedSessionId`: the id the preallocated row must get, for a
         * caller that has to know it before the machine starts the session
         * (a bot is recorded under its home chat's id first, so the session's
         * first bootstrap already knows it is a bot).
         */
        opts?: { reservedSessionId?: string; name?: string }
    ): ReturnType<RpcGateway['spawnSession']> {
        // Fresh machine spawns historically omitted existingSessionId, so
        // buildCliArgs could not stamp --hapi-session-id / --existing-session-id.
        // A runner restart before the first webhook then left no persisted PID
        // map and no argv id — StopSession returned unknown. Preallocate the
        // hub row (same pattern as fork / OpenCode clear) and pass that id.
        let allocatedSessionId = existingSessionId
        let preallocated = false
        if (!allocatedSessionId && namespace) {
            const machine = this.getMachineByNamespace(machineId, namespace)
                ?? this.getMachine(machineId)
            allocatedSessionId = opts?.reservedSessionId || randomUUID()
            this.sessionCache.getOrCreateSession(
                `machine-spawn:${allocatedSessionId}`,
                {
                    path: directory,
                    host: machine?.metadata?.host ?? 'unknown',
                    flavor: agent,
                    machineId,
                    startedBy: 'runner',
                    startedFromRunner: true,
                },
                null,
                namespace,
                model,
                effort,
                modelReasoningEffort,
                allocatedSessionId
            )
            preallocated = true
            if (opts?.name) {
                // Named before anything runs under it, so the first process to
                // bootstrap already reads this name.
                await this.sessionCache.renameSession(allocatedSessionId, opts.name).catch((error) => {
                    console.warn('[spawn] could not name the preallocated session', allocatedSessionId, error instanceof Error ? error.message : error)
                })
            }
        }

        let result: Awaited<ReturnType<RpcGateway['spawnSession']>>
        try {
            result = await this.rpcGateway.spawnSession(
                machineId,
                directory,
                agent,
                model,
                modelReasoningEffort,
                yolo,
                sessionType,
                worktreeName,
                resumeSessionId,
                effort,
                permissionMode,
                serviceTier,
                // Fresh prealloc stubs must not go down reopen (--existing-session-id):
                // Codex would demand a thread binding that does not exist yet (#1911).
                preallocated ? undefined : allocatedSessionId,
                collaborationMode,
                copilotAgentMode,
                startingMode,
                undefined,
                preallocated ? allocatedSessionId : undefined,
                resumeSessionAt
            )
        } catch (error) {
            // Ambiguous post-dispatch failure — keep the stub (child may exist).
            if (preallocated && allocatedSessionId) {
                this.withdrawTokenOfAStartThatDidNotHappen(allocatedSessionId)
                return {
                    type: 'error',
                    message: error instanceof Error ? error.message : String(error),
                }
            }
            throw error
        }

        if (result.type !== 'success' && preallocated && allocatedSessionId) {
            this.withdrawTokenOfAStartThatDidNotHappen(allocatedSessionId)
            const deleteStubIfStillPrealloc = async (): Promise<void> => {
                try {
                    // Session wire type has no tag — read the store row for stub check.
                    const stored = this.store.sessions.getSession(allocatedSessionId!)
                    if (!stored || !isMachineSpawnPreallocatedStub(stored)) return
                    const row = this.sessionCache.refreshSession(allocatedSessionId!)
                    if (!row) return
                    if (row.active) {
                        this.handleSessionEnd({ sid: allocatedSessionId!, time: Date.now(), reason: 'error' })
                    }
                    await this.deleteSession(allocatedSessionId!)
                } catch {
                    // Leave the stub visible rather than claiming cleanup succeeded.
                }
            }

            // Pre-exec rejection: runner never started an OS child — safe to delete.
            if (result.childStarted === false) {
                await deleteStubIfStillPrealloc()
                return result
            }

            // Ambiguous (RPC timeout, post-exec failure, etc.): keep the stub.
            // Do NOT call stopRunnerSession — that would kill a healthy late-booting
            // CLI — and do NOT deleteSession (ON DELETE CASCADE wipes transcript).
            // Matches the throw-path keep-stub policy above (#1911 Critical).
            // Archive of these stubs is allowed via isMachineSpawnPreallocatedStub
            // hatch in archiveSession (no hostPid → no process to confirm).
            return result
        }

        // Runner must bind the preallocated id — a divergent success id leaves
        // the stub as a silent ghost (#1911 Opus robustness note).
        if (
            result.type === 'success'
            && preallocated
            && allocatedSessionId
            && result.sessionId !== allocatedSessionId
        ) {
            console.warn(
                `[spawn] runner reported sessionId ${result.sessionId} but prealloc was ${allocatedSessionId}; treating as error and keeping stub`
            )
            return {
                type: 'error',
                message: `Runner reported unexpected session id ${result.sessionId} (expected ${allocatedSessionId})`,
            }
        }
        if (result.type === 'success') this.noteSpawnPlan(result.sessionId, result.plan)

        return result
    }

    /**
     * A start that did not happen — the runner refused it, or did not answer
     * — leaves the token the catalog's plan was given: the catalog asks the
     * relay for it before the runner is asked at all. With no process of the
     * session running there is nobody it is for, so it is withdrawn here and
     * on the runners; a process that does come up after all is given a new
     * one before its next prompt. Not when the session is running: another
     * process of it may hold the token.
     */
    private withdrawTokenOfAStartThatDidNotHappen(sessionId: string): void {
        if (this.sessionCache.getSession(sessionId)?.active) return
        this.modelRelay?.revokeSession(sessionId)
    }

    /**
     * The model a session is reopened on. One that was last started on another
     * model than its own, because the gateway of its own was away, is opened
     * on its own model again: the gateway may be back by now, and the catalog
     * says which it is — when it is still away, the session starts on the
     * replacement once more and the note stays. `session.model` holds what the
     * process last reported, which is the replacement's name by then; the note
     * is the one place the session's own model is left.
     */
    private async modelToReopenWith(sessionId: string): Promise<string | undefined> {
        const session = this.sessionCache.getSession(sessionId)
        const from = session?.metadata?.modelFallback?.from
        const machineId = session?.metadata?.machineId
        const agent = session?.metadata?.flavor
        if (!from || !machineId || (agent !== 'claude' && agent !== 'dsh')) return undefined
        // Only when the catalog has a plan for that model now. With the catalog switched off, or silent, the session is
        // opened on what it ran on (the replacement), and the note stays: the catalog's own value is never handed to
        // the runner as a model name without the plan that puts it on its gateway.
        const plan = await this.modelCatalog.planFor({ machineId, agent, model: from, sessionId, purpose: 'spawn' })
        return plan?.launch ? from : undefined
    }

    /**
     * A session that was just started says which gateway of the catalog its
     * process runs on — the same field a model switch writes. Without it the
     * row keeps only the agent's own model string once the first keepalive
     * came in, and a reopen would look for that name on the machine's own
     * gateway first.
     */
    private noteSpawnPlan(sessionId: string, plan: SpawnPlanOutcome | undefined): void {
        const session = this.sessionCache.getSession(sessionId)
        if (!session) return
        // However this start went, the process runs on the catalog's answer of now.
        this.sessionCache.setModelPlanStale(sessionId, null)
        // A process started from a plan of the catalog says so itself a moment later; one started without is taken at its word.
        if (plan && plan.sourceId !== null) this.plannedProcesses.add(sessionId)
        else this.plannedProcesses.delete(sessionId)
        if (plan?.fallback) {
            // The session could not be started on the model it is on. The row keeps saying which model that is
            // and which gateway it belongs to; this says what runs instead, so that nobody takes a task that
            // ran on another model for one that ran on the asked-for one.
            const fallback = {
                from: plan.fallback.from,
                fromSourceId: session.metadata?.modelSourceId ?? null,
                to: plan.fallback.to,
                toSourceId: plan.sourceId,
                at: Date.now(),
                reasonCode: plan.fallback.reasonCode ?? 'unreachable',
            }
            this.sessionCache.setModelFallback(sessionId, fallback)
            console.warn(`[MODEL CATALOG] session ${sessionId} is on ${fallback.from || 'no model'} (gateway ${fallback.fromSourceId ?? 'none'}), which cannot be used where it runs (${fallback.reasonCode}); started on ${fallback.to || 'the machine\'s default'} (gateway ${fallback.toSourceId ?? 'none'})`)
            return
        }
        const note = session.metadata?.modelFallback
        if (note && plan?.sourceId && (plan.model === undefined || namesTheSameModel(plan.model, note.from))) {
            // Started on its own model again, by the catalog's word (a plan that says so): the row says that model again — in the plan's
            // wording of it, the route as it is now — and not the replacement the last process reported; nothing stands in for it.
            const own = plan.model ?? note.from
            if (own !== session.model) {
                this.sessionCache.applySessionConfig(sessionId, { model: own })
                session.model = own
            }
            this.sessionCache.setModelFallback(sessionId, null)
        }
        // With no plan from the catalog (it is switched off, or silent) the row is left as it is, the note included.
        if (plan?.sourceId) this.sessionCache.setModelSourceId(sessionId, plan.sourceId)
    }

    /**
     * Spawn a fresh OpenCode HAPI session from a source that its own CLI has
     * already archived with the `cleared` lifecycle. Deliberately accepts only
     * that post-cleanup state: a target must never become active while the
     * source still owns an in-flight OpenCode turn or native compaction.
     */
    async clearOpenCodeSession(sessionId: string, namespace: string): Promise<ClearOpencodeSessionResult> {
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        const clearTailKey = `${namespace}:${sessionId}`
        const existing = this.opencodeClearTails.get(clearTailKey)
        if (existing) {
            return await existing
        }

        const task = this.clearOpenCodeSessionOnce(sessionId, namespace)
        this.opencodeClearTails.set(clearTailKey, task)
        try {
            return await task
        } finally {
            if (this.opencodeClearTails.get(clearTailKey) === task) {
                this.opencodeClearTails.delete(clearTailKey)
            }
        }
    }

    reserveOpenCodeClearSession(sessionId: string, namespace: string): ClearOpencodeSessionResult {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return { type: 'error', message: access.reason === 'access-denied' ? 'Session access denied' : 'Session not found', code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found' }
        }
        const source = access.session
        const metadata = source.metadata
        if (!source.active || metadata?.flavor !== 'opencode' || metadata.startedBy !== 'runner' || !metadata.machineId || !metadata.path) {
            return { type: 'error', message: 'Session is not an active runner-backed OpenCode session', code: 'clear_unavailable' }
        }
        const existing = metadata.opencodeClearOperation
        const operation = !existing || existing.state === 'aborted'
            ? { replacementSessionId: randomUUID(), state: 'reserved' as const, updatedAt: Date.now() }
            : existing
        if (operation !== existing && !this.persistClearOperation(sessionId, namespace, operation)) {
            return { type: 'error', message: 'Could not persist the OpenCode clear reservation', code: 'replacement_link_failed' }
        }
        const replacementMetadata = { ...metadata }
        delete replacementMetadata.opencodeSessionId
        delete replacementMetadata.supersededBySessionId
        delete replacementMetadata.opencodeClearOperation
        delete replacementMetadata.lifecycleState
        delete replacementMetadata.lifecycleStateSince
        delete replacementMetadata.archivedBy
        delete replacementMetadata.archiveReason
        replacementMetadata.startedFromRunner = true
        replacementMetadata.startedBy = 'runner'
        this.getOrCreateSession(`opencode-clear-replacement:${operation.replacementSessionId}`, replacementMetadata, null, namespace,
            source.model ?? undefined, source.effort ?? undefined, source.modelReasoningEffort ?? undefined, operation.replacementSessionId)
        return { type: 'success', sessionId: operation.replacementSessionId }
    }

    abortOpenCodeClearSession(
        sessionId: string,
        namespace: string,
        replacementSessionId: string,
        expectedState: 'reserved' | 'abort-needed' = 'reserved',
        requireInactive: boolean = false
    ): ClearOpencodeSessionResult {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) return { type: 'error', message: 'Session not found', code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found' }
        const operation = access.session.metadata?.opencodeClearOperation
        if (!operation) return { type: 'error', message: 'Clear reservation not found', code: 'clear_unavailable' }
        if (operation.state === 'aborted') {
            if (replacementSessionId !== operation.replacementSessionId) {
                return { type: 'error', message: 'Clear reservation not found', code: 'clear_unavailable' }
            }
            this.sessionCache.refreshConversationContent(operation.replacementSessionId)
            return { type: 'success', sessionId }
        }
        const required = { replacementSessionId, state: expectedState, requireInactive }
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const latest = this.sessionCache.getSessionByNamespace(sessionId, namespace) ?? this.sessionCache.refreshSession(sessionId)
            if (!latest?.metadata) break
            const current = latest.metadata.opencodeClearOperation
            if (!current) break
            if (current.replacementSessionId === required.replacementSessionId && current.state === 'aborted') {
                this.sessionCache.refreshConversationContent(current.replacementSessionId)
                return { type: 'success', sessionId }
            }
            if ((required.requireInactive && latest.active)
                || current.replacementSessionId !== required.replacementSessionId
                || current.state !== required.state) break
            if (this.store.inAnotherNamespaceThan(sessionId, current.replacementSessionId)) {
                // The session's metadata names a replacement in another namespace. An abort gives the
                // replacement's uninvoked messages back to this session, and its cancels with them: from
                // another namespace, none of that is this session's to have. The reservation stands.
                return { type: 'error', message: 'Clear reservation is not in this namespace', code: 'clear_unavailable' }
            }
            const result = this.store.abortOpenCodeClearOperation(sessionId, current.replacementSessionId, {
                ...latest.metadata,
                opencodeClearOperation: { ...current, state: 'aborted', updatedAt: Date.now(), error: undefined }
            }, latest.metadataVersion, namespace, required)
            if (result.result === 'success') {
                // The messages went back to this session; the cancels that stood for them in the replacement
                // go with them, as a later request of one is stored here again.
                this.messageService.carryCancelsBack(current.replacementSessionId, sessionId)
                this.sessionCache.refreshSession(sessionId)
                this.sessionCache.refreshConversationContent(current.replacementSessionId)
                return { type: 'success', sessionId }
            }
            if (result.result !== 'version-mismatch') break
            this.sessionCache.refreshSession(sessionId)
        }
        return { type: 'error', message: 'Could not abort clear reservation', code: 'replacement_link_failed' }
    }

    confirmOpenCodeClearCleanup(sessionId: string, namespace: string, replacementSessionId: string): ClearOpencodeSessionResult {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) return { type: 'error', message: 'Session not found', code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found' }
        const operation = access.session.metadata?.opencodeClearOperation
        if (!operation) return { type: 'error', message: 'Clear reservation not found', code: 'clear_unavailable' }
        if (operation.state === 'cleanup-confirmed' && operation.replacementSessionId === replacementSessionId) {
            return { type: 'success', sessionId: operation.replacementSessionId }
        }
        if (operation.state !== 'reserved') return { type: 'error', message: 'Clear reservation not found', code: 'clear_unavailable' }
        if (operation.replacementSessionId !== replacementSessionId) return { type: 'error', message: 'Clear reservation not found', code: 'clear_unavailable' }
        if (!this.transitionClearOperation(sessionId, namespace, operation, 'cleanup-confirmed')) {
            return { type: 'error', message: 'Could not confirm native cleanup', code: 'replacement_link_failed' }
        }
        return { type: 'success', sessionId: operation.replacementSessionId }
    }

    private async clearOpenCodeSessionOnce(sessionId: string, namespace: string): Promise<ClearOpencodeSessionResult> {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return {
                type: 'error',
                message: access.reason === 'access-denied' ? 'Session access denied' : 'Session not found',
                code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found'
            }
        }

        const source = access.session
        const metadata = source.metadata
        if (source.active
            || metadata?.flavor !== 'opencode'
            || metadata.lifecycleState !== 'archived'
            || metadata.archiveReason !== 'Cleared by /clear') {
            return {
                type: 'error',
                message: 'Session must be an archived OpenCode clear source',
                code: 'clear_unavailable'
            }
        }

        // A completed first request is the durable idempotency record used by
        // reconnecting/retrying CLI processes after their source socket closed.
        if (metadata.supersededBySessionId) {
            return { type: 'success', sessionId: metadata.supersededBySessionId }
        }

        if (!metadata.machineId || !metadata.path) {
            return {
                type: 'error',
                message: 'OpenCode clear source is missing machine or directory metadata',
                code: 'clear_unavailable'
            }
        }
        // The source metadata is client-controlled, so validate the recorded
        // machine through the namespace-scoped cache before any persistent or
        // runner-facing action.
        if (!this.getMachineByNamespace(metadata.machineId, namespace)) {
            return {
                type: 'error',
                message: 'OpenCode clear source machine is unavailable in this namespace',
                code: 'clear_unavailable'
            }
        }

        // Persist the replacement identity *before* asking a runner to create
        // a process. A retry after a lost RPC response therefore uses this same
        // HAPI id rather than accidentally spawning a second fresh session.
        let operation = metadata.opencodeClearOperation
        if (!operation) {
            operation = {
                replacementSessionId: randomUUID(),
                state: 'pending' as const,
                updatedAt: Date.now()
            }
            if (!this.persistClearOperation(sessionId, namespace, operation)) {
                return {
                    type: 'error',
                    message: 'Could not persist the OpenCode clear replacement operation',
                    code: 'replacement_link_failed'
                }
            }
        } else if (operation.state === 'failed') {
            operation = { ...operation, state: 'pending', updatedAt: Date.now(), error: undefined }
            if (!this.persistClearOperation(sessionId, namespace, operation)) {
                return {
                    type: 'error',
                    message: 'Could not resume the OpenCode clear replacement operation',
                    code: 'replacement_link_failed'
                }
            }
        }

        if (operation.state === 'reserved') {
            return { type: 'error', message: 'Native OpenCode cleanup is not confirmed', code: 'clear_unavailable' }
        }
        if (operation.state === 'cleanup-confirmed') {
            operation = { ...operation, state: 'finalizing', updatedAt: Date.now() }
            if (!this.persistClearOperation(sessionId, namespace, operation)) {
                return { type: 'error', message: 'Could not finalize the OpenCode clear reservation', code: 'replacement_link_failed' }
            }
        }

        const replacementMetadata = { ...metadata }
        delete replacementMetadata.opencodeSessionId
        delete replacementMetadata.supersededBySessionId
        delete replacementMetadata.opencodeClearOperation
        delete replacementMetadata.lifecycleState
        delete replacementMetadata.lifecycleStateSince
        delete replacementMetadata.archivedBy
        delete replacementMetadata.archiveReason
        replacementMetadata.startedFromRunner = true
        replacementMetadata.startedBy = 'runner'

        // bootstrapExistingSession requires an existing row. The stable id lets
        // a runner coalesce retries only while its spawned child remains alive;
        // replacement.active is the durable cross-runner reconciliation signal.
        const replacement = this.getOrCreateSession(
            `opencode-clear-replacement:${operation.replacementSessionId}`,
            replacementMetadata,
            null,
            namespace,
            source.model ?? undefined,
            source.effort ?? undefined,
            source.modelReasoningEffort ?? undefined,
            operation.replacementSessionId
        )

        // A previous request can have spawned the target but lost the source
        // link acknowledgement. Do not ask the runner again in that case.
        if (replacement.active) {
            return this.finishOpenCodeClear(sessionId, namespace, operation.replacementSessionId, operation)
        }

        // Do not supply a native OpenCode resume id. existingSessionId is only
        // the preallocated HAPI row; OpenCode starts a brand-new native thread.
        const spawned = await this.spawnSession(
            metadata.machineId,
            metadata.path,
            'opencode',
            source.model ?? undefined,
            source.modelReasoningEffort ?? undefined,
            false,
            undefined,
            undefined,
            undefined,
            source.effort ?? undefined,
            source.permissionMode ?? metadata.preferredPermissionMode,
            source.serviceTier ?? undefined,
            operation.replacementSessionId,
            source.collaborationMode
        )
        if (spawned.type === 'error') {
            this.persistClearOperationState(sessionId, namespace, operation, spawned.message)
            return { type: 'error', message: spawned.message, code: 'spawn_failed' }
        }
        if (spawned.sessionId !== operation.replacementSessionId) {
            const message = 'Runner returned an unexpected OpenCode clear replacement id'
            this.persistClearOperationState(sessionId, namespace, operation, message)
            return { type: 'error', message, code: 'spawn_failed' }
        }

        return this.finishOpenCodeClear(sessionId, namespace, operation.replacementSessionId, operation)
    }

    private finishOpenCodeClear(
        sessionId: string,
        namespace: string,
        replacementSessionId: string,
        operation: NonNullable<Session['metadata']>['opencodeClearOperation']
    ): ClearOpencodeSessionResult {
        if (!operation) {
            return {
                type: 'error',
                message: 'OpenCode clear operation was not persisted',
                code: 'replacement_link_failed'
            }
        }
        try {
            const moved = this.store.messages.moveUninvokedMessages(sessionId, replacementSessionId)
            if (moved > 0) {
                this.eventPublisher.emit({ type: 'messages-invalidated', sessionId })
                this.eventPublisher.emit({ type: 'messages-invalidated', sessionId: replacementSessionId })
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Could not move scheduled prompts to the fresh OpenCode session'
            this.persistClearOperationState(sessionId, namespace, operation, message)
            return { type: 'error', message, code: 'replacement_link_failed' }
        }
        // Move outliving jobs before writing supersededBySessionId. resolveAttachedJobSessionId
        // follows that link; without a transfer, heartbeats on the retained source id hit the
        // empty replacement while the meter row stays frozen on the archived source.
        this.transferAttachedJobs(sessionId, replacementSessionId, namespace)
        if (!this.persistClearReplacement(sessionId, namespace, replacementSessionId, operation)) {
            const message = 'Fresh OpenCode session started but the archived source could not be linked'
            this.persistClearOperationState(sessionId, namespace, operation, message)
            return {
                type: 'error',
                message,
                code: 'replacement_link_failed'
            }
        }
        this.messageService.releaseDeliverableQueuedMessages(replacementSessionId)
        return { type: 'success', sessionId: replacementSessionId }
    }

    private transitionClearOperation(
        sessionId: string,
        namespace: string,
        expected: NonNullable<NonNullable<Session['metadata']>['opencodeClearOperation']>,
        state: 'abort-needed' | 'cleanup-confirmed'
    ): boolean {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const latest = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!latest?.metadata) return false
            const current = latest.metadata.opencodeClearOperation
            if (current?.replacementSessionId === expected.replacementSessionId && current.state === state) return true
            if (current?.replacementSessionId !== expected.replacementSessionId || current.state !== expected.state) return false
            const result = this.store.transitionOpenCodeClearOperation(sessionId, {
                ...latest.metadata,
                opencodeClearOperation: { ...expected, state, updatedAt: Date.now(), error: undefined }
            }, latest.metadataVersion, namespace, {
                replacementSessionId: expected.replacementSessionId,
                state: expected.state
            })
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return true
            }
            if (result.result !== 'version-mismatch') return false
            this.sessionCache.refreshSession(sessionId)
        }
        return false
    }

    private persistClearOperation(
        sessionId: string,
        namespace: string,
        operation: NonNullable<Session['metadata']>['opencodeClearOperation']
    ): boolean {
        if (!operation) return false
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const latest = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!latest?.metadata) return false
            if (latest.metadata.supersededBySessionId) {
                return latest.metadata.supersededBySessionId === operation.replacementSessionId
            }
            const existing = latest.metadata.opencodeClearOperation
            if (existing && existing.replacementSessionId !== operation.replacementSessionId && existing.state !== 'aborted') return false
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                { ...latest.metadata, opencodeClearOperation: operation },
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return true
            }
            if (result.result !== 'version-mismatch') return false
            this.sessionCache.refreshSession(sessionId)
        }
        return false
    }

    private persistClearOperationState(
        sessionId: string,
        namespace: string,
        operation: NonNullable<Session['metadata']>['opencodeClearOperation'],
        error: string
    ): void {
        if (!operation) return
        this.persistClearOperation(sessionId, namespace, {
            ...operation,
            state: 'failed',
            updatedAt: Date.now(),
            error: error.slice(0, 500)
        })
    }

    private persistClearReplacement(
        sessionId: string,
        namespace: string,
        replacementSessionId: string,
        operation: NonNullable<Session['metadata']>['opencodeClearOperation']
    ): boolean {
        if (!operation) return false
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const latest = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!latest?.metadata) return false
            if (latest.metadata.supersededBySessionId) {
                return latest.metadata.supersededBySessionId === replacementSessionId
            }
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                {
                    ...latest.metadata,
                    supersededBySessionId: replacementSessionId,
                    opencodeClearOperation: {
                        ...operation,
                        state: 'completed',
                        updatedAt: Date.now(),
                        error: undefined
                    }
                },
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return true
            }
            if (result.result !== 'version-mismatch') return false
            this.sessionCache.refreshSession(sessionId)
        }
        return false
    }

    private resolveFlavor(session: Session): AgentFlavor {
        const flavor = session.metadata?.flavor
        return isKnownFlavor(flavor) ? flavor : 'claude'
    }

    private resolveAgentResumeId(session: Session, namespace: string, opts: { persist?: boolean } = {}): string | null {
        const metadata = session.metadata
        if (!metadata) {
            return null
        }

        const flavor = this.resolveFlavor(session)
        if (flavor === 'codex') {
            return metadata.codexSessionId ?? this.recoverCodexSessionIdFromMessages(session.id, namespace, opts)
        }
        if (flavor === 'gemini') return metadata.geminiSessionId ?? null
        if (flavor === 'opencode') return metadata.opencodeSessionId ?? null
        if (flavor === 'grok') return metadata.grokSessionId ?? null
        if (flavor === 'agy') return metadata.agySessionId ?? null
        if (flavor === 'cursor') return metadata.cursorSessionId ?? null
        if (flavor === 'kimi') return metadata.kimiSessionId ?? null
        if (flavor === 'copilot') return metadata.copilotSessionId ?? null
        if (flavor === 'pi') return metadata.piSessionId ?? null
        // DSH resumes its native ACP session via session/resume; without a
        // stored id never fall through to a stale Claude id and advertise a
        // false resume path.
        if (flavor === 'dsh') return metadata.dshSessionId ?? null
        // Hermes persists gateway sessions in its own state store; HAPI resumes
        // through ACP `session/resume`. Never fall through to a stale cross-flavor id.
        if (flavor === 'hermes') return metadata.hermesSessionId ?? null

        // Berry persists sessions in its own SQLite store; same resume shape.
        if (flavor === 'berry') return metadata.berrySessionId ?? null

        // ZCode (zcode-acp-server bridge) lazy session ids are stable across
        // bridge restarts; resume goes through ACP `session/resume` (never
        // session/load). Never fall through to a stale cross-flavor id.
        if (flavor === 'zcode') return metadata.zcodeSessionId ?? null

        return metadata.claudeSessionId ?? this.recoverClaudeSessionIdFromMessages(session.id, namespace, opts)
    }

    /**
     * What a resume of the session would run. `persist: false` for a caller that
     * only asks — a plan, a dry run — because recovering an agent session id from
     * the transcript writes it back to the row, and a page that promises to start
     * nothing must not write (2026-12-11 audit).
     */
    resolveLocalResumeTarget(sessionId: string, namespace: string, opts: { persist?: boolean } = {}): LocalResumeTargetResult {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return {
                type: 'error',
                message: access.reason === 'access-denied' ? 'Session access denied' : 'Session not found',
                code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found'
            }
        }

        if (this.archivedForkPending(access.sessionId, namespace)) {
            return { type: 'error', message: 'Archived fork is pending; retry that fork before resuming', code: 'resume_unavailable' }
        }

        const session = access.session
        const metadata = session.metadata
        if (metadata?.codexRuntime?.kind === 'attached') {
            return { type: 'error', message: 'Open this Codex session on the owning desktop to sync it, or use hapi attach for a manual bridge. HAPI cannot cold-resume it.', code: 'resume_unavailable' }
        }
        if (!metadata || typeof metadata.path !== 'string' || metadata.path.length === 0) {
            return { type: 'error', message: 'Session metadata missing path', code: 'resume_unavailable' }
        }

        const agentSessionId = this.resolveAgentResumeId(session, namespace, opts)
        if (!agentSessionId) {
            return {
                type: 'error',
                message: 'Resume session ID unavailable. Start a new session in this directory, or retry after the agent has initialized.',
                code: 'resume_unavailable'
            }
        }

        return {
            type: 'success',
            target: {
                sessionId: access.sessionId,
                flavor: this.resolveFlavor(session),
                directory: metadata.path,
                machineId: metadata.machineId,
                host: metadata.host,
                active: session.active,
                thinking: session.thinking,
                controlledByUser: session.agentState?.controlledByUser === true,
                agentSessionId,
                model: session.model ?? null,
                effort: session.effort ?? null,
                modelReasoningEffort: session.modelReasoningEffort ?? null,
                permissionMode: session.permissionMode,
                collaborationMode: session.collaborationMode,
                copilotAgentMode: session.copilotAgentMode
            }
        }
    }

    listLocalResumableSessions(namespace: string, opts?: { machineId?: string }): ResumableSession[] {
        return this.getSessionsByNamespace(namespace)
            .map((session) => this.resolveLocalResumeTarget(session.id, namespace))
            .filter((result): result is { type: 'success'; target: LocalResumeTarget } => result.type === 'success')
            .map(({ target }) => {
                const session = this.getSessionByNamespace(target.sessionId, namespace)
                return {
                    sessionId: target.sessionId,
                    flavor: target.flavor,
                    directory: target.directory,
                    machineId: target.machineId,
                    host: target.host,
                    active: target.active,
                    thinking: target.thinking,
                    controlledByUser: target.controlledByUser,
                    agentSessionId: target.agentSessionId,
                    model: target.model,
                    effort: target.effort,
                    modelReasoningEffort: target.modelReasoningEffort,
                    permissionMode: target.permissionMode,
                    collaborationMode: target.collaborationMode,
                    copilotAgentMode: target.copilotAgentMode,
                    updatedAt: session?.updatedAt ?? 0,
                    name: session?.metadata?.name,
                    summary: session?.metadata?.summary?.text,
                    promptTitle: session?.metadata?.promptTitle,
                    firstUserMessage: this.resolveFirstUserMessage(target.sessionId)
                }
            })
            .filter((session) => !opts?.machineId || session.machineId === opts.machineId)
            .sort((a, b) => b.updatedAt - a.updatedAt)
    }

    /**
     * Intentional terminal revive of an inactive session (`hapi resume`,
     * `hapi claude --resume`): clear a hub-authored archive before the CLI
     * reopens the row with `--existing-session-id`, the same way hub reopen
     * does before spawning. The #1911 guard still rejects CLI metadata writes
     * that try to un-archive on their own.
     */
    async prepareLocalResume(sessionId: string, namespace: string): Promise<LocalResumePrepareResult> {
        const access = this.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return access.reason === 'access-denied'
                ? { type: 'error', message: 'Session access denied', code: 'access_denied' }
                : { type: 'error', message: 'Session not found', code: 'session_not_found' }
        }
        if (access.session.active) {
            return { type: 'error', message: 'Session is active; hand it off before reopening locally', code: 'session_active' }
        }
        const metadata = access.session.metadata
        if (metadata?.lifecycleState !== 'archived' || metadata.archivedBy !== 'hub') {
            return { type: 'success', revived: false }
        }
        await this.sessionCache.clearSessionArchiveMetadata(access.sessionId)
        return { type: 'success', revived: true }
    }

    /**
     * Find the HAPI session that owns a native Claude session id (current or
     * rotated-away), so a terminal `hapi claude --resume <id>` reopens that
     * session instead of minting a duplicate HAPI id. `target: null` means no
     * HAPI session owns the id yet.
     */
    resolveLocalResumeTargetByAgentSessionId(
        agentSessionId: string,
        namespace: string,
        opts?: { machineId?: string }
    ): LocalResumeTargetByAgentResult {
        const candidates: Array<{ session: Session; match: 'current' | 'historical' }> = []
        for (const session of this.getSessionsByNamespace(namespace)) {
            if (this.resolveFlavor(session) !== 'claude') continue
            const metadata = session.metadata
            if (opts?.machineId && metadata?.machineId && metadata.machineId !== opts.machineId) continue
            const match = matchesClaudeSessionId(metadata, agentSessionId)
            if (match) candidates.push({ session, match })
        }
        if (candidates.length === 0) {
            return { type: 'success', target: null, historical: false }
        }

        // Current-id owners beat historical ones; then the live row; then recency.
        candidates.sort((a, b) => {
            if (a.match !== b.match) return a.match === 'current' ? -1 : 1
            if (a.session.active !== b.session.active) return a.session.active ? -1 : 1
            return b.session.updatedAt - a.session.updatedAt
        })
        const best = candidates[0]!
        const result = this.resolveLocalResumeTarget(best.session.id, namespace)
        if (result.type === 'error') {
            return { type: 'error', message: result.message, code: 'resume_unavailable' }
        }
        return { type: 'success', target: result.target, historical: best.match === 'historical' }
    }

    private resolveFirstUserMessage(sessionId: string): string | undefined {
        for (const message of this.store.messages.getFirstMessages(sessionId, 50)) {
            const roleWrapped = unwrapRoleWrappedRecordEnvelope(message.content)
            const text = roleWrapped?.role === 'user'
                ? extractUserMessageText(roleWrapped.content)
                : roleWrapped?.role === 'agent'
                    ? extractClaudeUserMessageTextFromAgentOutput(roleWrapped.content)
                    : undefined
            if (text) return text
        }

        return undefined
    }

    /**
     * tiann/hapi#824 — sync-on-open auto-migration. Returns the (possibly
     * refreshed-from-cache) session. If the session is a legacy stream-json
     * Cursor session AND the env flag is on, attempts a transplant migration
     * synchronously before the caller spawns the runner.
     *
     * The migrator's verify probe runs in an isolated HAPI_HOME (see
     * verifyInTempHome), so this method is safe to call even when other ACP
     * transports are alive on the host: per tiann/hapi#832, two `agent acp`
     * processes coexist on the same host without conflict, and swear01's
     * tiann/hapi#835 refactors the agent-acp-active lock into a cross-process
     * refcount that explicitly supports this. We rely on #835 landing before
     * this PR — see manifest layer ordering and the dependency note in
     * PR #34's body.
     *
     * Failure modes are all soft — the session is returned unchanged and the
     * caller proceeds with the legacy launcher.
     */
    private async maybeAutoMigrateLegacyCursorSession(session: Session, namespace: string): Promise<Session> {
        const md = session.metadata
        const flagRaw = process.env.HAPI_CURSOR_LEGACY_AUTO_MIGRATE?.trim().toLowerCase() ?? ''
        console.info('[auto-migrate] considering', {
            sessionId: session.id,
            flavor: md?.flavor ?? null,
            proto: md?.cursorSessionProtocol ?? null,
            hasCursorId: typeof md?.cursorSessionId === 'string' && md.cursorSessionId.length > 0,
            envFlag: flagRaw === '' ? '(unset; default on)' : flagRaw
        })

        if (flagRaw === '0' || flagRaw === 'false' || flagRaw === 'no' || flagRaw === 'off') {
            console.info('[auto-migrate] skipped: env flag disabled', { sessionId: session.id })
            return session
        }
        if (!md || md.flavor !== 'cursor') {
            console.info('[auto-migrate] skipped: not a cursor session', { sessionId: session.id, flavor: md?.flavor ?? null })
            return session
        }
        if (md.cursorSessionProtocol === 'acp') {
            console.info('[auto-migrate] skipped: already ACP', { sessionId: session.id })
            return session
        }
        if (typeof md.cursorSessionId !== 'string' || md.cursorSessionId.length === 0) {
            console.info('[auto-migrate] skipped: no cursorSessionId', { sessionId: session.id })
            return session
        }

        console.info('[auto-migrate] starting transplant', { sessionId: session.id, cursorSessionId: md.cursorSessionId })
        // UX A++: surface the migration to the user via a banner in the
        // web UI. We set `cursorMigrationState='in_progress'` on the row
        // BEFORE the long-running transplant; the sessionCache.refresh()
        // call emits a `session-updated` SSE event the web client uses to
        // render the banner. The flag is cleared on success by the same
        // metadata write that flips cursorSessionProtocol to 'acp' (see
        // flipCursorSessionProtocolToAcp) so the banner disappears in the
        // same render tick the chat re-renders as ACP — no flicker. On
        // failure we clear the flag explicitly in the catch path below.
        const flagSet = this.setCursorMigrationStateInProgress(session.id, namespace)
        let bannerCleanupNeeded = flagSet
        try {
            const migrator = this.buildMigratorForRequest({})
            // Codex #34 P2 (round 13): for inactive rows whose metadata
            // still reads `lifecycleState === 'running'` (e.g. orphaned by
            // a hub crash where the lifecycle transition didn't land), the
            // migrator's preflight refuses with `running_refused` unless
            // `forceArchiveRunning` is true. resumeSession's caller-side
            // guard already ensured `session.active === false` (see the
            // early-return above), so we know there's no runner to yank;
            // the `running` lifecycle is stale metadata, not a live agent.
            // This is exactly the stale-row case the sync-on-open path is
            // meant to clean up — refusing here would defeat the whole
            // point and silently fall back to the legacy launcher forever.
            const outcome = await migrator.migrateOne(session, { forceArchiveRunning: true })
            if (outcome.ok) {
                console.info('[auto-migrate] success', {
                    sessionId: session.id,
                    cursorSessionId: md.cursorSessionId,
                    acpSessionId: outcome.acpSessionId,
                    durationMs: outcome.durationMs,
                    sourceRemoved: outcome.sourceRemoved,
                    replayNotifications: outcome.replayNotifications,
                    lastUsedModelPreserved: outcome.lastUsedModelPreserved
                })
                // Successful migration already cleared the flag atomically
                // in flipCursorSessionProtocolToAcp; skip the cleanup write.
                bannerCleanupNeeded = false
                const refreshed = this.sessionCache.getSessionByNamespace(session.id, namespace)
                if (refreshed) return refreshed
                return session
            }
            // tiann/hapi#872: ambiguous source store OR size-mismatch
            // means the migrator refused to transplant likely-alien
            // content. Surface this to the UI banner instead of silently
            // clearing the in-progress flag, so the operator can act
            // (verify which workspace-hash drawer holds the real history,
            // delete the stale siblings, retry) rather than have us
            // silently fall back to the legacy launcher and pretend the
            // ambiguity never happened.
            if (outcome.reason === 'ambiguous_legacy_store' || outcome.reason === 'size_mismatch') {
                console.warn('[auto-migrate] refusing to transplant; surfacing ambiguous banner', {
                    sessionId: session.id,
                    reason: outcome.reason,
                    message: outcome.message
                })
                const promoted = this.setCursorMigrationStateAmbiguous(session.id, namespace)
                if (promoted) {
                    // We replaced the in-progress flag with the
                    // ambiguous flag; the cleanup write below would
                    // wipe both, so suppress it.
                    bannerCleanupNeeded = false
                } else {
                    // Promotion to 'ambiguous' failed (cache miss, repeated
                    // version-mismatch, or non-version write failure). The
                    // operator-facing warning above already fired; the
                    // finally{} block will fall through to clear the
                    // in-progress flag so the user is not left with a
                    // permanent "Upgrading..." banner. Log so the gap is
                    // diagnosable from journalctl. tiann/hapi#872.
                    console.warn('[auto-migrate] failed to promote cursorMigrationState to "ambiguous"; banner will clear via cleanup', {
                        sessionId: session.id,
                        reason: outcome.reason
                    })
                }
                return session
            }
            // Soft fail — log and let the legacy launcher handle it.
            console.info('[auto-migrate] legacy cursor session left as stream-json', {
                sessionId: session.id,
                reason: outcome.reason,
                message: outcome.message
            })
        } catch (err) {
            console.warn('[auto-migrate] unexpected error; falling back to legacy launcher', {
                sessionId: session.id,
                err: err instanceof Error ? err.message : String(err)
            })
        } finally {
            // Failure or exception path: clear the in-progress banner flag
            // so the user isn't left with a permanent "Upgrading..." banner
            // even though we silently fell back to the legacy launcher.
            if (bannerCleanupNeeded) {
                this.clearCursorMigrationState(session.id, namespace)
            }
        }
        return session
    }

    /**
     * Replace `cursorMigrationState='in_progress'` with `'ambiguous'` so
     * the web banner can switch from "Upgrading..." to "Manual resolution
     * needed". Returns true if the new flag persisted. tiann/hapi#872.
     */
    private setCursorMigrationStateAmbiguous(sessionId: string, namespace: string): boolean {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const latest = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!latest?.metadata) return false
            if (latest.metadata.cursorMigrationState === 'ambiguous') return true
            const nextMetadata = { ...latest.metadata, cursorMigrationState: 'ambiguous' as const }
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                nextMetadata,
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return true
            }
            if (result.result === 'version-mismatch') {
                this.sessionCache.refreshSession(sessionId)
                continue
            }
            return false
        }
        return false
    }

    /**
     * Set `metadata.cursorMigrationState='in_progress'` on the session row
     * with a single retry on version-mismatch. Returns true if the flag was
     * persisted (so the caller knows the finally-cleanup is required), false
     * if the write failed entirely — in which case the banner never appeared
     * and there's nothing to clean up. UX A++ helper for the auto-migrate
     * banner; see maybeAutoMigrateLegacyCursorSession.
     */
    private setCursorMigrationStateInProgress(sessionId: string, namespace: string): boolean {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const latest = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!latest?.metadata) return false
            if (latest.metadata.cursorMigrationState === 'in_progress') return true
            const nextMetadata = { ...latest.metadata, cursorMigrationState: 'in_progress' as const }
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                nextMetadata,
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return true
            }
            if (result.result === 'version-mismatch') {
                this.sessionCache.refreshSession(sessionId)
                continue
            }
            return false
        }
        return false
    }

    /**
     * Clear `metadata.cursorMigrationState` (failure / exception cleanup).
     * Idempotent; safe to call when the flag was never set. UX A++ helper.
     */
    private clearCursorMigrationState(sessionId: string, namespace: string): void {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const latest = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!latest?.metadata) return
            if (latest.metadata.cursorMigrationState === undefined) return
            const nextMetadata: typeof latest.metadata = { ...latest.metadata }
            delete nextMetadata.cursorMigrationState
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                nextMetadata,
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return
            }
            if (result.result === 'version-mismatch') {
                this.sessionCache.refreshSession(sessionId)
                continue
            }
            return
        }
    }

    /** Inactive session with directory path but no agent thread and no prior user turn. */
    private canFreshSpawnNeverStartedSession(session: Session, sessionId: string, namespace: string): boolean {
        const metadata = session.metadata
        if (metadata?.codexRuntime?.kind === 'attached') return false
        if (!metadata || typeof metadata.path !== 'string' || metadata.path.length === 0) {
            return false
        }
        if (this.resolveAgentResumeId(session, namespace)) {
            return false
        }
        return this.store.messages.getFirstMessages(sessionId, 1).length === 0
    }

    private isOpenCodeClearSource(session: Session): boolean {
        const metadata = session.metadata
        return metadata?.flavor === 'opencode'
            && (metadata.archiveReason === 'Cleared by /clear'
                || (metadata.opencodeClearOperation !== undefined && metadata.opencodeClearOperation.state !== 'aborted')
                || metadata.supersededBySessionId !== undefined)
    }

    private async recoverInactiveReservedClear(session: Session, namespace: string): Promise<boolean> {
        const operation = session.metadata?.opencodeClearOperation
        const machineId = session.metadata?.machineId
        if (session.active || operation?.state !== 'reserved' || !machineId) return false
        try {
            const status = await this.rpcGateway.stopRunnerSession(machineId, session.id)
            if (status === 'still_alive' || status === 'unknown') return false
            return this.abortOpenCodeClearSession(
                session.id, namespace, operation.replacementSessionId, 'reserved', true
            ).type === 'success'
        } catch {
            return false
        }
    }

    async resumeSession(sessionId: string, namespace: string, opts?: { permissionMode?: PermissionMode }): Promise<ResumeSessionResult> {
        if (this.archivedForkPending(sessionId, namespace)) {
            return { type: 'error', message: 'Archived fork is in progress; retry the fork before reopening', code: 'resume_failed' }
        }
        const isPty = this.isPtySession(sessionId, namespace)
        if (!isPty) {
            const existing = this.resumeTails.get(sessionId)
            if (existing) return await existing
        }

        if (this.historyActionsInFlight.has(sessionId)) {
            return { type: 'error', message: 'Archived fork is in progress; retry the fork before reopening', code: 'resume_failed' }
        }
        this.historyActionsInFlight.add(sessionId)
        const promise = (async () => {
            try {
                return await this.resumeSessionUnlocked(sessionId, namespace, opts)
            } finally {
                this.historyActionsInFlight.delete(sessionId)
                this.resumeTails.delete(sessionId)
            }
        })()
        if (!isPty) {
            this.resumeTails.set(sessionId, promise)
        }
        return await promise
    }

    private async resumeSessionUnlocked(sessionId: string, namespace: string, opts?: { permissionMode?: PermissionMode }): Promise<ResumeSessionResult> {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return {
                type: 'error',
                message: access.reason === 'access-denied' ? 'Session access denied' : 'Session not found',
                code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found'
            }
        }

        let initialSession = access.session
        if (initialSession.metadata?.dshForkPending) {
            return { type: 'error', message: 'The native DSH fork startup is not yet verified', code: 'resume_unavailable' }
        }
        if (initialSession.metadata?.codexResumePending) {
            if (!await this.reconcileCodexResume(initialSession)) return { type: 'error', message: 'Codex resume startup is still unconfirmed', code: 'resume_failed', rollbackSafe: false }
            initialSession = this.sessionCache.getSessionByNamespace(sessionId, namespace) ?? initialSession
        }
        if (await this.recoverInactiveReservedClear(initialSession, namespace)) {
            initialSession = this.sessionCache.getSessionByNamespace(sessionId, namespace) ?? initialSession
        }
        if (this.isOpenCodeClearSource(initialSession)) {
            return {
                type: 'error',
                message: 'This OpenCode session was replaced by /clear',
                code: 'resume_unavailable'
            }
        }
        const initialPtyMode =
            (initialSession.agentState as { startingMode?: 'local' | 'remote' | 'pty' } | null)?.startingMode === 'pty'
        if (initialPtyMode && this.ptyResumeInFlightIds.has(access.sessionId)) {
            return { type: 'error', message: 'PTY resume is already in progress', code: 'resume_failed' }
        }
        if (
            initialPtyMode
            && this.ptyResumeQuarantinedIds.has(access.sessionId)
            && !initialSession.metadata?.ptyResumeAttempt
        ) {
            return { type: 'error', message: 'PTY resume cleanup is incomplete', code: 'resume_failed', rollbackSafe: false }
        }
        if (initialSession.metadata?.ptyResumeAttempt) {
            const reconciled = await this.reconcilePersistedPtyResumeAttempt(initialSession)
            if (!reconciled) {
                return {
                    type: 'error',
                    message: 'PTY resume timed out and the child is still active',
                    code: 'resume_failed',
                    rollbackSafe: false,
                }
            }
            this.ptyResumeQuarantinedIds.delete(access.sessionId)
            initialSession = this.sessionCache.getSessionByNamespace(access.sessionId, namespace) ?? initialSession
        }
        if (initialSession.active) {
            return { type: 'success', sessionId: access.sessionId }
        }

        // tiann/hapi#824 — invisible, automatic, per-session ACP migration on
        // first open. If this is a legacy stream-json Cursor session and we
        // can safely migrate it right now (no other agent acp transport
        // would block the post-migration ACP launcher), run the transplant
        // synchronously before resuming. The user sees the regular session
        // loading state for ~3–5s longer; the session opens as ACP.
        const session = await this.maybeAutoMigrateLegacyCursorSession(initialSession, namespace)

        const targetResult = this.resolveLocalResumeTarget(access.sessionId, namespace)
        let flavor: AgentFlavor
        let resumeToken: string | undefined
        let directory: string

        if (targetResult.type === 'success') {
            flavor = targetResult.target.flavor
            resumeToken = targetResult.target.agentSessionId
            directory = targetResult.target.directory
        } else if (
            targetResult.code === 'resume_unavailable'
            && this.canFreshSpawnNeverStartedSession(session, access.sessionId, namespace)
        ) {
            const metadata = session.metadata!
            flavor = this.resolveFlavor(session)
            resumeToken = undefined
            directory = metadata.path
        } else {
            return targetResult
        }

        const metadata = session.metadata!

        const targetMachine = this.resolveOnlineMachineForSession(
            session,
            namespace,
            {
                strictMachineId: flavor === 'cursor'
                    || ((flavor === 'pi' || flavor === 'opencode' || flavor === 'dsh' || flavor === 'hermes' || flavor === 'berry' || flavor === 'zcode') && resumeToken !== undefined)
            }
        )
        if (!targetMachine) {
            return { type: 'error', message: 'No machine online', code: 'no_machine_online' }
        }

        if (flavor === 'pi' && resumeToken && targetMachine.runnerState?.capabilities?.piExistingSessionResume !== true) {
            return { type: 'error', message: 'Pi resume requires an upgraded runner', code: 'resume_failed' }
        }

        const requiresPiNativeReady = flavor === 'pi' && resumeToken !== undefined
        if (requiresPiNativeReady) {
            if (this.isPiResumeBlocked(access.sessionId)) {
                return { type: 'error', message: 'Pi resume is already in progress', code: 'resume_failed' }
            }
            this.piResumeInFlightIds.add(access.sessionId)
            this.sessionReadyIds.delete(access.sessionId)
            try {
                await this.writePiResumeAttempt(access.sessionId, namespace, {
                    state: 'resuming',
                    machineId: targetMachine.id,
                    startedAt: Date.now(),
                    archiveSnapshot: {
                        lifecycleState: metadata.lifecycleState,
                        lifecycleStateSince: metadata.lifecycleStateSince,
                        archivedBy: metadata.archivedBy,
                        archiveReason: metadata.archiveReason,
                    },
                })
            } catch {
                this.piResumeInFlightIds.delete(access.sessionId)
                return { type: 'error', message: 'Failed to record Pi resume attempt', code: 'resume_failed' }
            }
        }

        if (flavor === 'cursor' && resumeToken) {
            try {
                const chatStatus = await this.rpcGateway.getCursorChatStoreStatus(
                    targetMachine.id,
                    directory,
                    resumeToken,
                    metadata.homeDir
                )
                if (!chatStatus.onDisk) {
                    return {
                        type: 'error',
                        message: 'Cursor chat data is no longer available on the recorded machine',
                        code: 'resume_unavailable'
                    }
                }
                // Thread dir without store.db: nothing was ever persisted, so
                // there is nothing to resume; start a fresh Cursor thread.
                if (chatStatus.store === 'empty') {
                    resumeToken = undefined
                }
            } catch (error) {
                // Soft-fail on probe skew / missing handler (#1084): definitive
                // onDisk:false still blocks above; probe errors must not be
                // reported as missing chat data.
                const message = error instanceof Error ? error.message : 'Failed to inspect Cursor chat store'
                console.warn('[resume] Cursor chat-store probe failed; proceeding with reopen attempt', {
                    sessionId: access.sessionId,
                    machineId: targetMachine.id,
                    message
                })
            }
        }

        const metadataPermissionMode = session.metadata?.preferredPermissionMode
        const preferredPermissionMode = metadataPermissionMode === 'yolo' && opts?.permissionMode === 'default'
            ? metadataPermissionMode
            : opts?.permissionMode
                ?? session.permissionMode
                ?? metadataPermissionMode
        const resumedStartingMode =
            (session.agentState as { startingMode?: 'local' | 'remote' | 'pty' } | null)?.startingMode === 'pty'
                ? 'pty'
                : undefined
        if (resumedStartingMode === 'pty') {
            if (this.ptyResumeInFlightIds.has(access.sessionId)) {
                return { type: 'error', message: 'PTY resume is already in progress', code: 'resume_failed' }
            }
            this.ptyResumeInFlightIds.add(access.sessionId)
            // Persist before spawn so a Hub restart cannot forget an in-place
            // child whose readiness outcome is still unknown.
            try {
                await this.writePtyResumeAttempt(access.sessionId, namespace, {
                    state: 'resuming',
                    machineId: targetMachine.id,
                    startedAt: Date.now(),
                    archiveSnapshot: {
                        lifecycleState: metadata.lifecycleState,
                        lifecycleStateSince: metadata.lifecycleStateSince,
                        archivedBy: metadata.archivedBy,
                        archiveReason: metadata.archiveReason,
                    },
                })
            } catch {
                this.ptyResumeInFlightIds.delete(access.sessionId)
                return { type: 'error', message: 'Failed to record PTY resume attempt', code: 'resume_failed' }
            }
            // PTY reopen intentionally reuses the archived session id. Any
            // readiness bit from the previous process must not satisfy the
            // replacement process's readiness barrier.
            this.sessionReadyIds.delete(access.sessionId)
        }
        let piResumeSucceeded = false
        let ptyResumeSucceeded = false
        try {
            // #1911 M1: clear archived lifecycle immediately before spawn so the
            // CLI is not refused / cannot CAS-resurrect. Pi/PTY attempt rows
            // above already captured archiveSnapshot while the row was archived.
            const liveBeforeSpawn = this.sessionCache.getSessionByNamespace(access.sessionId, namespace)
                ?? this.sessionCache.refreshSession(access.sessionId)
            if (liveBeforeSpawn?.metadata?.lifecycleState === 'archived') {
                try {
                    await this.sessionCache.clearSessionArchiveMetadata(access.sessionId)
                } catch (error) {
                    const message = error instanceof Error ? error.message : 'Failed to clear archive metadata'
                    return { type: 'error', message, code: 'resume_failed' }
                }
            }

            if (flavor === 'codex' && resumeToken) {
                this.sessionReadyIds.delete(access.sessionId)
                this.writeCodexResumePending(access.sessionId, namespace, { machineId: targetMachine.id, nativeSessionId: resumeToken })
            }
            // A row that says no gateway (from before the hub wrote them): the relay's record of the session says which one it
            // was calling, so that the session is opened on that gateway and not on the machine's own model of that name.
            await this.noteGatewayFromRelayIfNone(access.sessionId)
            const spawnResult = await this.rpcGateway.spawnSession(
                targetMachine.id,
                directory,
                flavor,
                await this.modelToReopenWith(access.sessionId) ?? session.model ?? undefined,
                session.modelReasoningEffort ?? undefined,
                undefined,
                undefined,
                undefined,
                resumeToken,
                session.effort ?? undefined,
                preferredPermissionMode,
                session.serviceTier ?? undefined,
                access.sessionId,
                session.collaborationMode ?? undefined,
                session.copilotAgentMode ?? undefined,
                resumedStartingMode
            )

            if (spawnResult.type !== 'success') {
                this.withdrawTokenOfAStartThatDidNotHappen(access.sessionId)
                if (flavor === 'codex' && resumeToken) {
                    if (spawnResult.childStarted === false) this.writeCodexResumePending(access.sessionId, namespace, undefined)
                    else return { type: 'error', message: spawnResult.message, code: 'resume_failed', rollbackSafe: false }
                }
                // Delivery failures (engine socket gone / ack deadline blown) are
                // reported as their own codes so callers can distinguish them
                // from genuine resume failures.
                const spawnErrorCode = spawnResult.code === 'rpc_target_missing' || spawnResult.code === 'engine_unresponsive'
                    ? spawnResult.code
                    : 'resume_failed'
                if (requiresPiNativeReady) {
                    const stopped = await this.terminateInPlacePiResume(
                        targetMachine.id,
                        access.sessionId,
                        namespace
                    )
                    if (!stopped) {
                        await this.quarantinePiResume(access.sessionId, namespace, targetMachine.id)
                        return {
                            type: 'error',
                            message: spawnResult.message,
                            code: spawnErrorCode,
                            rollbackSafe: false,
                        }
                    }
                }
                return { type: 'error', message: spawnResult.message, code: spawnErrorCode }
            }

            if (requiresPiNativeReady && spawnResult.sessionId !== access.sessionId) {
                const removed = await this.terminateUnexpectedPiTemp(
                    targetMachine.id,
                    spawnResult.sessionId,
                    access.sessionId,
                    namespace
                )
                return {
                    type: 'error',
                    message: removed
                        ? 'Pi runner created an unexpected session; upgrade the runner and retry'
                        : 'Pi runner created an unexpected live session; upgrade the runner and retry',
                    code: 'resume_failed'
                }
            }

            this.noteSpawnPlan(spawnResult.sessionId, spawnResult.plan)
            const becameActive = await this.waitForSessionActive(spawnResult.sessionId)
            if (!becameActive) {
                if (resumedStartingMode === 'pty') {
                    const current = this.sessionCache.getSessionByNamespace(access.sessionId, namespace)
                    const stopped = current
                        ? await this.reconcilePersistedPtyResumeAttempt(current)
                        : false
                    if (!stopped) {
                        this.ptyResumeQuarantinedIds.add(access.sessionId)
                        return {
                            type: 'error',
                            message: 'PTY resume failed and the child is still active',
                            code: 'resume_failed',
                            rollbackSafe: false,
                        }
                    }
                }
                if (requiresPiNativeReady) {
                    const inactive = await this.terminateInPlacePiResume(
                        targetMachine.id,
                        access.sessionId,
                        namespace
                    )
                    if (!inactive) {
                        await this.quarantinePiResume(access.sessionId, namespace, targetMachine.id)
                        return { type: 'error', message: 'Pi resume failed and the child is still active', code: 'resume_failed', rollbackSafe: false }
                    }
                }
                return { type: 'error', message: 'Session failed to become active', code: 'resume_failed' }
            }

            const needsReadyBeforeSuccess = resumedStartingMode === 'pty'
                || requiresPiNativeReady
                || (
                    spawnResult.sessionId !== access.sessionId
                    && flavor === 'cursor'
                    && metadata.cursorSessionProtocol === 'acp'
                )
            if (needsReadyBeforeSuccess) {
                const readyResult = await this.waitForSessionReady(spawnResult.sessionId)
                if (readyResult !== 'ready') {
                    if (resumedStartingMode === 'pty' && readyResult === 'timeout') {
                        let status: 'stopped' | 'already_gone' | 'still_alive' | 'unknown'
                        try {
                            status = await this.rpcGateway.stopRunnerSession(
                                targetMachine.id,
                                spawnResult.sessionId
                            )
                        } catch {
                            status = 'still_alive'
                        }
                        let inactive = false
                        if (status === 'already_gone') {
                            const current = this.sessionCache.getSession(spawnResult.sessionId)
                            if (current?.active) {
                                this.handleSessionEnd({ sid: spawnResult.sessionId, time: Date.now(), reason: 'error' })
                            }
                            inactive = true
                        } else if (status === 'stopped') {
                            inactive = await this.waitForSessionInactive(spawnResult.sessionId)
                        }
                        if (!inactive) {
                            this.ptyResumeQuarantinedIds.add(access.sessionId)
                            try {
                                const existingAttempt = this.sessionCache.getSession(access.sessionId)
                                    ?.metadata?.ptyResumeAttempt
                                await this.writePtyResumeAttempt(access.sessionId, namespace, {
                                    ...existingAttempt,
                                    state: 'quarantined',
                                    machineId: targetMachine.id,
                                    startedAt: Date.now(),
                                })
                            } catch {
                                // The durable pre-spawn `resuming` marker remains
                                // the restart-safe fail-closed source of truth.
                            }
                            return {
                                type: 'error',
                                message: 'PTY resume timed out and the child is still active',
                                code: 'resume_failed',
                                rollbackSafe: false,
                            }
                        }
                    }
                    if (requiresPiNativeReady && readyResult !== 'ended') {
                        const inactive = await this.terminateInPlacePiResume(
                            targetMachine.id,
                            access.sessionId,
                            namespace
                        )
                        if (!inactive) {
                            await this.quarantinePiResume(access.sessionId, namespace, targetMachine.id)
                            return { type: 'error', message: 'Pi native resume timed out and the child is still active', code: 'resume_failed', rollbackSafe: false }
                        }
                    }
                    if (resumedStartingMode === 'pty') {
                        try {
                            // Child stopped after timeout — restore archive from
                            // the attempt snapshot (clear-before-spawn already ran).
                            await this.writePtyResumeAttempt(access.sessionId, namespace, null, true)
                        } catch {
                            this.ptyResumeQuarantinedIds.add(access.sessionId)
                            return {
                                type: 'error',
                                message: 'PTY resume failed and cleanup metadata could not be cleared',
                                code: 'resume_failed',
                                rollbackSafe: false,
                            }
                        }
                    }
                    const message = flavor === 'pi'
                        ? readyResult === 'ended'
                            ? 'Pi session ended before native resume completed'
                            : 'Pi session failed to become native-ready'
                        : resumedStartingMode === 'pty'
                            ? readyResult === 'ended'
                                ? 'Session ended before the agent PTY became ready'
                                : 'Session failed to become ready'
                        : readyResult === 'ended'
                            ? 'Session ended before Cursor ACP load completed'
                            : 'Session failed to become ready'
                    return { type: 'error', message, code: 'resume_failed' }
                }
            }

            if (spawnResult.sessionId !== access.sessionId) {
                const oldSession = this.sessionCache.getSessionByNamespace(access.sessionId, namespace)
                if (oldSession) {
                    try {
                        // Enumeration cleanup for the deleted old row fires via
                        // the onSessionMergedAway hook wired in the constructor.
                        await this.sessionCache.mergeSessions(access.sessionId, spawnResult.sessionId, namespace)
                    } catch (error) {
                        const message = error instanceof Error ? error.message : 'Failed to merge resumed session'
                        return { type: 'error', message, code: 'resume_failed' }
                    }
                }
            }

            this.sessionCache.markSessionActive(spawnResult.sessionId)
            piResumeSucceeded = true
            if (requiresPiNativeReady) await this.writePiResumeAttempt(access.sessionId, namespace, null)
            if (resumedStartingMode === 'pty') {
                try {
                    await this.writePtyResumeAttempt(access.sessionId, namespace, null)
                    this.ptyResumeQuarantinedIds.delete(access.sessionId)
                    ptyResumeSucceeded = true
                } catch {
                    this.ptyResumeQuarantinedIds.add(access.sessionId)
                    return {
                        type: 'error',
                        message: 'PTY resumed but cleanup metadata could not be cleared',
                        code: 'resume_failed',
                        rollbackSafe: false,
                    }
                }
            }
            return { type: 'success', sessionId: spawnResult.sessionId }
        } finally {
            if (resumedStartingMode === 'pty') {
                this.ptyResumeInFlightIds.delete(access.sessionId)
                // Do not clear a deliberate fail-closed `resuming` marker left
                // when quarantine write failed or still_alive refused stop —
                // those paths add ptyResumeQuarantinedIds and keep the durable
                // attempt (with archiveSnapshot) as the restart-safe truth.
                if (
                    !ptyResumeSucceeded
                    && !this.ptyResumeQuarantinedIds.has(access.sessionId)
                    && this.sessionCache.getSession(access.sessionId)?.metadata?.ptyResumeAttempt?.state === 'resuming'
                ) {
                    await this.writePtyResumeAttempt(access.sessionId, namespace, null, true).catch(() => {})
                }
            }
            if (requiresPiNativeReady) {
                this.piResumeInFlightIds.delete(access.sessionId)
                if (!piResumeSucceeded && this.sessionCache.getSession(access.sessionId)?.metadata?.piResumeAttempt?.state === 'resuming') {
                    await this.writePiResumeAttempt(access.sessionId, namespace, null, true).catch(() => {})
                }
                if (piResumeSucceeded) {
                    this.triggerDedupIfNeeded(access.sessionId)
                }
            }
        }
    }

    /**
     * Revive an archived session so the web UI can reach it again.
     *
     * Behaviour:
     * - Active session: idempotent no-op (`resumed: false`).
     * - Non-archived inactive session: forwards to `resumeSession` without touching metadata.
     * - Archived session: validates that the agent has enough metadata to resume (Cursor
     *   sessions require a `cursorSessionId` once they have any messages), clears the
     *   archive metadata (`lifecycleState`, `archivedBy`, `archiveReason`), defaults the
     *   Cursor protocol to `stream-json` for pre-#799 sessions, then forwards to
     *   `resumeSession`. The CLI's `sessionFactory` will re-stamp `lifecycleState='running'`
     *   when it boots, so we do not pre-write that here.
     *
     * Failure rollback: if `resumeSession` fails (no machine online, spawn timeout, etc.)
     * the archive snapshot is restored so the operator can retry without losing
     * `archiveReason`/`archivedBy`/`lifecycleState` and the UI still shows the row as
     * archived rather than a dangling inactive non-archived ghost.
     *
     * Returns `incomplete` (HTTP 422 from the route layer) when the agent metadata
     * needed to resume is missing.
     */
    async reopenSession(sessionId: string, namespace: string): Promise<ReopenSessionResult> {
        if (this.archivedForkPending(sessionId, namespace)) {
            return { type: 'error', message: 'Archived fork is in progress; retry the fork before reopening', code: 'resume_failed' }
        }
        const isPty = this.isPtySession(sessionId, namespace)
        if (!isPty) {
            const existing = this.reopenTails.get(sessionId)
            if (existing) return await existing

            const existingResume = this.resumeTails.get(sessionId)
            if (existingResume) {
                const result = await existingResume
                return result.type === 'error'
                    ? { type: 'error', message: result.message, code: result.code }
                    : { type: 'success', sessionId: result.sessionId, resumed: true }
            }
        }

        if (this.historyActionsInFlight.has(sessionId)) {
            return { type: 'error', message: 'Archived fork is in progress; retry the fork before reopening', code: 'resume_failed' }
        }
        this.historyActionsInFlight.add(sessionId)
        const promise = (async () => {
            try {
                return await this.reopenSessionUnlocked(sessionId, namespace)
            } finally {
                this.historyActionsInFlight.delete(sessionId)
                this.reopenTails.delete(sessionId)
            }
        })()
        if (!isPty) {
            this.reopenTails.set(sessionId, promise)
        }
        return await promise
    }

    private async reopenSessionUnlocked(sessionId: string, namespace: string): Promise<ReopenSessionResult> {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return {
                type: 'error',
                message: access.reason === 'access-denied' ? 'Session access denied' : 'Session not found',
                code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found'
            }
        }

        let session = access.session
        if (session.metadata?.codexResumePending) {
            const result = await this.resumeSessionUnlocked(sessionId, namespace)
            return result.type === 'error' ? result : { type: 'success', sessionId: result.sessionId, resumed: true }
        }
        if (await this.recoverInactiveReservedClear(session, namespace)) {
            session = this.sessionCache.getSessionByNamespace(sessionId, namespace) ?? session
        }
        let metadata = session.metadata
        const isPtyResume =
            (session.agentState as { startingMode?: 'local' | 'remote' | 'pty' } | null)?.startingMode === 'pty'
        if (isPtyResume && this.ptyResumeInFlightIds.has(access.sessionId)) {
            return { type: 'error', message: 'PTY resume is already in progress', code: 'resume_failed' }
        }

        if (
            this.ptyResumeQuarantinedIds.has(access.sessionId)
            && !metadata?.ptyResumeAttempt
        ) {
            return { type: 'error', message: 'PTY resume cleanup is incomplete', code: 'resume_failed' }
        }
        if (metadata?.ptyResumeAttempt) {
            const reconciled = await this.reconcilePersistedPtyResumeAttempt(session)
            if (!reconciled) {
                return {
                    type: 'error',
                    message: 'PTY resume timed out and the child is still active',
                    code: 'resume_failed',
                }
            }
            this.ptyResumeQuarantinedIds.delete(access.sessionId)
            session = this.sessionCache.getSessionByNamespace(access.sessionId, namespace) ?? session
            metadata = session.metadata
        }

        if (this.isOpenCodeClearSource(session)) {
            return {
                type: 'error',
                message: 'This OpenCode session was replaced by /clear',
                code: 'resume_unavailable'
            }
        }

        if (metadata?.flavor === 'pi' && this.isPiResumeBlocked(access.sessionId)) {
            if (session.active) {
                return { type: 'error', message: 'Pi resume is already in progress', code: 'resume_failed' }
            }
            if (metadata.piResumeAttempt && !this.piResumeInFlightIds.has(access.sessionId)) {
                const reconciled = await this.reconcilePersistedPiResumeAttempt(session)
                return {
                    type: 'error',
                    message: reconciled
                        ? 'Previous Pi resume attempt was cleaned up; retry'
                        : 'Pi resume is already in progress',
                    code: 'resume_failed'
                }
            }
            return { type: 'error', message: 'Pi resume is already in progress', code: 'resume_failed' }
        }

        if (session.active) {
            return { type: 'success', sessionId: access.sessionId, resumed: false }
        }

        const isArchived = metadata?.lifecycleState === 'archived'

        if (isArchived && metadata) {
            if (metadata.flavor === 'cursor' && !metadata.cursorSessionId) {
                const hasMessages = this.store.messages.getFirstMessages(access.sessionId, 1).length > 0
                if (hasMessages) {
                    return {
                        type: 'incomplete',
                        message: 'Cursor session id is missing from metadata; reopen requires the original cursor chat id',
                        missing: ['cursorSessionId']
                    }
                }
            }

            const archiveSnapshot = {
                lifecycleState: metadata.lifecycleState,
                archivedBy: metadata.archivedBy,
                archiveReason: metadata.archiveReason,
                lifecycleStateSince: metadata.lifecycleStateSince
            }

            // #1911 M1: clear runs inside resumeSession immediately before spawn
            // (after Pi/PTY attempt rows capture archiveSnapshot). Hub restart
            // between clear and spawn leaves a non-archived inactive row;
            // archiveSnapshot still rolls back on resume failure while alive.
            const resumeResult = await this.resumeSessionUnlocked(access.sessionId, namespace)
            if (resumeResult.type === 'error') {
                // Never restore archived metadata over a live Pi child. A live
                // row blocks retry by itself and must remain visible as active.
                const current = this.sessionCache.getSessionByNamespace(access.sessionId, namespace)
                if (resumeResult.rollbackSafe !== false && !current?.active) {
                    try {
                        await this.sessionCache.restoreSessionArchiveMetadata(access.sessionId, archiveSnapshot)
                    } catch {
                        // Swallow restore failures - the resume error is the more important signal.
                    }
                }
                return resumeResult
            }

            const after = this.sessionCache.getSessionByNamespace(access.sessionId, namespace)?.metadata
            const cursorSessionProtocol = after?.flavor === 'cursor'
                && (after.cursorSessionProtocol === 'acp' || after.cursorSessionProtocol === 'stream-json')
                ? after.cursorSessionProtocol
                : undefined

            return {
                type: 'success',
                sessionId: resumeResult.sessionId,
                resumed: true,
                ...(cursorSessionProtocol ? { cursorSessionProtocol } : {})
            }
        }

        // Not active and not archived (e.g. brand-new session that has not yet connected,
        // or one that ended without writing archive metadata). Forward to resume so the
        // operator still gets one-click revival.
        const resumeResult = await this.resumeSessionUnlocked(access.sessionId, namespace)
        if (resumeResult.type === 'error') {
            return resumeResult
        }

        return { type: 'success', sessionId: resumeResult.sessionId, resumed: true }
    }

    async handoffSessionToLocal(sessionId: string, namespace: string): Promise<LocalHandoffResult> {
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return {
                type: 'error',
                message: access.reason === 'access-denied' ? 'Session access denied' : 'Session not found',
                code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found'
            }
        }

        if (access.session.metadata?.capabilities?.concurrentClients) {
            return { type: 'error', message: 'Shared sessions attach without handoff', code: 'control_mode_not_applicable' }
        }
        if (!access.session.active) {
            return { type: 'success' }
        }

        if (access.session.agentState?.controlledByUser === true && !access.session.metadata?.capabilities?.concurrentClients) {
            return {
                type: 'error',
                message: 'Session is already controlled by a local terminal',
                code: 'already_local'
            }
        }

        try {
            await this.rpcGateway.handoffSessionToLocal(access.sessionId)
        } catch (error) {
            return {
                type: 'error',
                message: error instanceof Error ? error.message : String(error),
                code: 'handoff_failed'
            }
        }

        const inactive = await this.waitForSessionInactive(access.sessionId)
        if (!inactive) {
            return {
                type: 'error',
                message: 'Timed out waiting for remote session to hand off',
                code: 'handoff_failed'
            }
        }

        return { type: 'success' }
    }

    private recoverClaudeSessionIdFromMessages(sessionId: string, namespace: string, opts: { persist?: boolean } = {}): string | null {
        const messages = this.messageService.getMessages(sessionId, 200)
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            const found = this.extractClaudeSessionId(messages[i].content)
            if (!found) continue

            return opts.persist === false ? found : this.persistRecoveredAgentSessionId(sessionId, namespace, 'claudeSessionId', found)
        }
        return null
    }

    private recoverCodexSessionIdFromMessages(sessionId: string, namespace: string, opts: { persist?: boolean } = {}): string | null {
        const messages = this.messageService.getMessages(sessionId, 200)
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            const content = messages[i].content
            if (this.isCodexContextResetMessage(content)) return null

            const found = this.extractCodexParentThreadId(content)
            if (!found) continue

            return opts.persist === false ? found : this.persistRecoveredAgentSessionId(sessionId, namespace, 'codexSessionId', found)
        }
        return null
    }

    private isCodexContextResetMessage(value: unknown): boolean {
        const message = asRecord(value)
        const content = asRecord(message?.content)
        const event = asRecord(content?.data)
        return message?.role === 'agent'
            && content?.type === 'event'
            && event?.type === 'message'
            && event.message === 'Context was reset'
    }

    private extractCodexParentThreadId(value: unknown): string | null {
        const message = asRecord(value)
        const content = asRecord(message?.content)
        const event = asRecord(content?.data)
        if (message?.role !== 'agent' || content?.type !== 'codex' || !event) {
            return null
        }

        const scope = asRecord(event.scope)
        const roles = [event.scope_role, event.scopeRole, scope?.role]
            .filter((role) => role !== undefined)
        if (roles.length === 0 || roles.some((role) => role !== 'parent')) {
            return null
        }

        const threadIds: string[] = []
        for (const threadId of [event.thread_id, event.threadId, scope?.thread_id, scope?.threadId]) {
            if (threadId === undefined) continue

            const normalized = this.normalizeAgentSessionId(threadId)
            if (!normalized) return null
            threadIds.push(normalized)
        }
        const uniqueThreadIds = [...new Set(threadIds)]
        return uniqueThreadIds.length === 1 ? uniqueThreadIds[0] : null
    }

    private extractClaudeSessionId(value: unknown): string | null {
        if (!value || typeof value !== 'object') {
            return null
        }

        const obj = value as Record<string, unknown>
        const direct = this.normalizeAgentSessionId(obj.session_id) ?? this.normalizeAgentSessionId(obj.sessionId)
        if (direct) {
            return direct
        }

        const content = obj.content
        if (content && typeof content === 'object') {
            const found = this.extractClaudeSessionId(content)
            if (found) return found
        }

        const data = obj.data
        if (data && typeof data === 'object') {
            const found = this.extractClaudeSessionId(data)
            if (found) return found
        }

        return null
    }

    private normalizeAgentSessionId(value: unknown): string | null {
        if (typeof value !== 'string') {
            return null
        }
        const trimmed = value.trim()
        return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)
            ? trimmed
            : null
    }

    private persistRecoveredAgentSessionId(
        sessionId: string,
        namespace: string,
        field: 'claudeSessionId' | 'codexSessionId',
        agentSessionId: string
    ): string {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const latest = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!latest?.metadata) return agentSessionId

            const existingAgentSessionId = latest.metadata[field]
            if (typeof existingAgentSessionId === 'string') {
                return existingAgentSessionId
            }

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                { ...latest.metadata, [field]: agentSessionId },
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return agentSessionId
            }
            if (result.result !== 'version-mismatch') {
                return agentSessionId
            }

            this.sessionCache.refreshSession(sessionId)
            const refreshed = this.sessionCache.getSessionByNamespace(sessionId, namespace)
            const authoritativeAgentSessionId = refreshed?.metadata?.[field]
            if (typeof authoritativeAgentSessionId === 'string') {
                return authoritativeAgentSessionId
            }
        }
        return agentSessionId
    }

    private hasSameAgentSessionIds(
        prev: Session['metadata'] | null,
        next: NonNullable<Session['metadata']>
    ): boolean {
        return (prev?.codexSessionId ?? null) === (next.codexSessionId ?? null)
            && (prev?.claudeSessionId ?? null) === (next.claudeSessionId ?? null)
            && (prev?.geminiSessionId ?? null) === (next.geminiSessionId ?? null)
            && (prev?.opencodeSessionId ?? null) === (next.opencodeSessionId ?? null)
            && (prev?.grokSessionId ?? null) === (next.grokSessionId ?? null)
            && (prev?.cursorSessionId ?? null) === (next.cursorSessionId ?? null)
            && (prev?.piSessionId ?? null) === (next.piSessionId ?? null)
            && (prev?.kimiSessionId ?? null) === (next.kimiSessionId ?? null)
            && (prev?.agySessionId ?? null) === (next.agySessionId ?? null)
            && (prev?.copilotSessionId ?? null) === (next.copilotSessionId ?? null)
    }

    private canRunCursorDedup(session: Session): boolean {
        if (this.piResumeInFlightIds.has(session.id) || this.piResumeQuarantinedIds.has(session.id)) return false
        if (session.metadata?.piResumeAttempt) return false
        if (this.sessionCache.getSessions().some((candidate) => candidate.metadata?.piResumeAttempt?.childSessionId === session.id)) return false
        const piSessionId = session.metadata?.piSessionId
        if (piSessionId && this.sessionCache.getSessions().some((candidate) =>
            candidate.id !== session.id
            && candidate.namespace === session.namespace
            && candidate.metadata?.piResumeAttempt !== undefined
            && candidate.metadata.piSessionId === piSessionId
        )) return false
        if (session.metadata?.flavor !== 'cursor') {
            return true
        }
        if (session.metadata?.cursorSessionProtocol !== 'acp') {
            return true
        }
        return this.sessionReadyIds.has(session.id)
    }

    private async terminateInPlacePiResume(
        machineId: string,
        sessionId: string,
        namespace: string
    ): Promise<boolean> {
        const existingAttempt = this.sessionCache.getSession(sessionId)?.metadata?.piResumeAttempt
        await this.writePiResumeAttempt(sessionId, namespace, {
            ...existingAttempt,
            state: 'terminating',
            machineId,
            startedAt: Date.now(),
        })
        let status: 'stopped' | 'already_gone' | 'still_alive' | 'unknown'
        try {
            status = await this.rpcGateway.stopRunnerSession(machineId, sessionId)
        } catch {
            status = 'still_alive'
        }

        await new Promise((resolve) => setTimeout(resolve, 0))
        const session = this.sessionCache.refreshSession(sessionId) ?? this.sessionCache.getSession(sessionId)
        const attemptClearedByEnd = session?.metadata?.piResumeAttempt === undefined
        if (status === 'still_alive' || status === 'unknown') {
            if (attemptClearedByEnd) return true
            return false
        }
        if (session?.active) this.handleSessionEnd({ sid: sessionId, time: Date.now(), reason: 'error' })
        await this.writePiResumeAttempt(sessionId, namespace, null, true).catch(() => {})
        return true
    }

    private async terminateUnexpectedPiTemp(
        machineId: string,
        sessionId: string,
        originalSessionId: string,
        namespace: string
    ): Promise<boolean> {
        this.piUnexpectedTempOriginalIds.set(sessionId, originalSessionId)
        const existingAttempt = this.sessionCache.getSession(originalSessionId)?.metadata?.piResumeAttempt
        await this.writePiResumeAttempt(originalSessionId, namespace, {
            ...existingAttempt,
            state: 'terminating',
            machineId,
            startedAt: Date.now(),
            childSessionId: sessionId,
        })
        let status: 'stopped' | 'already_gone' | 'still_alive' | 'unknown'
        try {
            status = await this.rpcGateway.stopRunnerSession(machineId, sessionId)
        } catch {
            status = 'still_alive'
        }

        await new Promise((resolve) => setTimeout(resolve, 0))
        const session = this.sessionCache.refreshSession(sessionId) ?? this.sessionCache.getSession(sessionId)
        const original = this.sessionCache.refreshSession(originalSessionId) ?? this.sessionCache.getSession(originalSessionId)
        const attemptClearedByEnd = original?.metadata?.piResumeAttempt === undefined
        if ((status === 'still_alive' || status === 'unknown') && !attemptClearedByEnd) {
            await this.writePiResumeAttempt(originalSessionId, namespace, {
                ...existingAttempt,
                state: 'quarantined',
                machineId,
                startedAt: Date.now(),
                childSessionId: sessionId,
            })
            return false
        }
        if (session?.active) this.handleSessionEnd({ sid: sessionId, time: Date.now(), reason: 'error' })
        const remaining = this.sessionCache.getSession(sessionId)
        if (remaining && !remaining.active) {
            await this.sessionCache.deleteSession(sessionId)
            this.releaseSessionEnumerations(sessionId)
        }
        this.piUnexpectedTempOriginalIds.delete(sessionId)
        await this.writePiResumeAttempt(originalSessionId, namespace, null, true).catch(() => {})
        return true
    }

    private async quarantinePiResume(sessionId: string, namespace: string, machineId: string): Promise<void> {
        this.piResumeQuarantinedIds.add(sessionId)
        const existingAttempt = this.sessionCache.getSession(sessionId)?.metadata?.piResumeAttempt
        await this.writePiResumeAttempt(sessionId, namespace, {
            ...existingAttempt,
            state: 'quarantined',
            machineId,
            startedAt: Date.now(),
        })
    }

    private isPiResumeBlocked(sessionId: string): boolean {
        const metadataAttempt = this.sessionCache.getSession(sessionId)?.metadata?.piResumeAttempt
        return this.piResumeInFlightIds.has(sessionId)
            || this.piResumeQuarantinedIds.has(sessionId)
            || metadataAttempt !== undefined
            || [...this.piUnexpectedTempOriginalIds.values()].includes(sessionId)
    }

    private async writePiResumeAttempt(
        sessionId: string,
        namespace: string,
        attempt: PiResumeAttempt | null,
        restoreArchive = false
    ): Promise<void> {
        for (let i = 0; i < 5; i += 1) {
            const current = this.sessionCache.getSessionByNamespace(sessionId, namespace) ?? this.sessionCache.refreshSession(sessionId)
            if (!current?.metadata) return
            const next = { ...current.metadata }
            if (attempt) next.piResumeAttempt = attempt
            else {
                const snapshot = current.metadata.piResumeAttempt?.archiveSnapshot
                delete next.piResumeAttempt
                if (restoreArchive && snapshot) {
                    if (snapshot.lifecycleState === undefined) delete next.lifecycleState
                    else next.lifecycleState = snapshot.lifecycleState
                    if (snapshot.lifecycleStateSince === undefined) delete next.lifecycleStateSince
                    else next.lifecycleStateSince = snapshot.lifecycleStateSince
                    if (snapshot.archivedBy === undefined) delete next.archivedBy
                    else next.archivedBy = snapshot.archivedBy
                    if (snapshot.archiveReason === undefined) delete next.archiveReason
                    else next.archiveReason = snapshot.archiveReason
                }
            }
            const result = this.store.sessions.updateSessionMetadata(sessionId, next, current.metadataVersion, namespace, { touchUpdatedAt: false })
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return
            }
            if (result.result !== 'version-mismatch') throw new Error('Failed to update Pi resume attempt')
            this.sessionCache.refreshSession(sessionId)
        }
        throw new Error('Pi resume attempt metadata was modified concurrently')
    }

    private async clearPiAttemptForEndedSession(endedSessionId: string, restoreArchive: boolean): Promise<void> {
        const ended = this.sessionCache.getSession(endedSessionId)
        if (ended?.metadata?.piResumeAttempt) {
            await this.writePiResumeAttempt(endedSessionId, ended.namespace, null, restoreArchive).catch(() => {})
            return
        }
        for (const session of this.sessionCache.getSessions()) {
            if (session.metadata?.piResumeAttempt?.childSessionId === endedSessionId) {
                await this.writePiResumeAttempt(session.id, session.namespace, null, true).catch(() => {})
            }
        }
    }

    private async writePtyResumeAttempt(
        sessionId: string,
        namespace: string,
        attempt: PtyResumeAttempt | null,
        restoreArchive = false
    ): Promise<void> {
        for (let i = 0; i < 5; i += 1) {
            const current = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!current?.metadata) throw new Error('PTY resume attempt session metadata is unavailable')
            const next = { ...current.metadata }
            if (attempt) next.ptyResumeAttempt = attempt
            else {
                const snapshot = current.metadata.ptyResumeAttempt?.archiveSnapshot
                delete next.ptyResumeAttempt
                if (restoreArchive && snapshot) {
                    if (snapshot.lifecycleState === undefined) delete next.lifecycleState
                    else next.lifecycleState = snapshot.lifecycleState
                    if (snapshot.lifecycleStateSince === undefined) delete next.lifecycleStateSince
                    else next.lifecycleStateSince = snapshot.lifecycleStateSince
                    if (snapshot.archivedBy === undefined) delete next.archivedBy
                    else next.archivedBy = snapshot.archivedBy
                    if (snapshot.archiveReason === undefined) delete next.archiveReason
                    else next.archiveReason = snapshot.archiveReason
                }
            }
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                next,
                current.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return
            }
            if (result.result !== 'version-mismatch') throw new Error('Failed to update PTY resume attempt')
            this.sessionCache.refreshSession(sessionId)
        }
        throw new Error('PTY resume attempt metadata was modified concurrently')
    }

    private async reconcilePersistedPtyResumeAttempt(session: Session): Promise<boolean> {
        const attempt = session.metadata?.ptyResumeAttempt
        if (!attempt) return true
        let status: 'stopped' | 'already_gone' | 'still_alive' | 'unknown'
        try {
            status = await this.rpcGateway.stopRunnerSession(attempt.machineId, session.id)
        } catch {
            return false
        }
        if (status === 'still_alive' || status === 'unknown') return false

        const current = this.sessionCache.getSession(session.id)
        if (current?.active) {
            this.handleSessionEnd({ sid: session.id, time: Date.now(), reason: 'error' })
        }
        try {
            // Restore archive from the attempt snapshot when cleaning a failed
            // resume (clear-before-spawn already dropped live archive fields).
            await this.writePtyResumeAttempt(session.id, session.namespace, null, true)
            this.ptyResumeQuarantinedIds.delete(session.id)
            return true
        } catch {
            this.ptyResumeQuarantinedIds.add(session.id)
            return false
        }
    }

    private async reconcilePersistedPiResumeAttempt(session: Session): Promise<boolean> {
        const attempt = session.metadata?.piResumeAttempt
        if (!attempt) return true
        const childSessionId = attempt.childSessionId ?? session.id
        let status: 'stopped' | 'already_gone' | 'still_alive' | 'unknown'
        try {
            status = await this.rpcGateway.stopRunnerSession(attempt.machineId, childSessionId)
        } catch {
            return false
        }
        if (status === 'still_alive' || status === 'unknown') return false

        const child = this.sessionCache.getSession(childSessionId)
        if (child?.active) this.handleSessionEnd({ sid: childSessionId, time: Date.now(), reason: 'error' })
        if (childSessionId !== session.id) {
            const remaining = this.sessionCache.getSession(childSessionId)
            if (remaining && !remaining.active) {
                await this.sessionCache.deleteSession(childSessionId)
                this.releaseSessionEnumerations(childSessionId)
            }
        }
        await this.writePiResumeAttempt(session.id, session.namespace, null, true)
        this.piResumeQuarantinedIds.delete(session.id)
        this.piUnexpectedTempOriginalIds.delete(childSessionId)
        return true
    }

    private recordPromptTitle(sessionId: string, content: unknown): void {
        const metadata = this.sessionCache.getSession(sessionId)?.metadata
        if (!metadata || metadata.name?.trim() || metadata.summary?.text?.trim() || metadata.promptTitle) return
        const title = createPromptTitle(content)
        if (!title) return
        try {
            this.sessionCache.updatePromptTitle(sessionId, title)
        } catch {
            // A display-only title must never interrupt message delivery.
        }
    }

    private triggerDedupIfNeeded(sessionId: string): void {
        const session = this.sessionCache.getSession(sessionId)
        if (session?.metadata) {
            if (!this.canRunCursorDedup(session)) {
                return
            }
            void this.sessionCache.deduplicateByAgentSessionId(sessionId).catch(() => {
                // best-effort: web-side safety net hides remaining duplicates
            })
        }
    }

    async waitForSessionActive(sessionId: string, timeoutMs: number = 15_000): Promise<boolean> {
        const start = Date.now()
        while (Date.now() - start < timeoutMs) {
            const session = this.getSession(sessionId)
            if (session?.active) {
                return true
            }
            await new Promise((resolve) => setTimeout(resolve, 250))
        }
        return false
    }

    async waitForSessionReady(sessionId: string, timeoutMs: number = 60_000): Promise<'ready' | 'ended' | 'timeout'> {
        const start = Date.now()
        while (Date.now() - start < timeoutMs) {
            if (this.sessionReadyIds.has(sessionId)) {
                return 'ready'
            }
            const session = this.getSession(sessionId)
            if (!session?.active) {
                return 'ended'
            }
            await new Promise((resolve) => setTimeout(resolve, 250))
        }
        return 'timeout'
    }

    async waitForSessionInactive(sessionId: string, timeoutMs: number = 15_000): Promise<boolean> {
        const start = Date.now()
        while (Date.now() - start < timeoutMs) {
            const session = this.getSession(sessionId)
            if (!session?.active) {
                return true
            }
            await new Promise((resolve) => setTimeout(resolve, 250))
        }
        return false
    }

    async checkPathsExist(machineId: string, paths: string[]): ReturnType<RpcGateway['checkPathsExist']> {
        return await this.rpcGateway.checkPathsExist(machineId, paths)
    }

    async getAgentAvailability(machineId: string): ReturnType<RpcGateway['getAgentAvailability']> {
        return await this.rpcGateway.getAgentAvailability(machineId)
    }

    async getUsageQuerySettings(machineId: string, agent: UsageQueryAgent): Promise<UsageQuerySettingsResponse> {
        return await this.rpcGateway.getUsageQuerySettings(machineId, agent)
    }

    async saveUsageQuerySettings(
        machineId: string,
        agent: UsageQueryAgent,
        settings: UsageQueryAgentSettings
    ): Promise<UsageQuerySettingsResponse> {
        return await this.rpcGateway.saveUsageQuerySettings(machineId, agent, settings)
    }

    async testUsageQueryTemplate(
        machineId: string,
        agent: UsageQueryAgent,
        template: UsageQueryTemplate
    ): Promise<UsageQueryResult> {
        return await this.rpcGateway.testUsageQueryTemplate(machineId, agent, template)
    }

    async queryUsage(
        machineId: string,
        agent: UsageQueryAgent,
        force = false
    ): Promise<UsageQueryResult> {
        return await this.rpcGateway.queryUsage(machineId, agent, force)
    }

    /**
     * Agent-quota snapshots served through agentQuotasCache. Fresh hits and
     * live fetches pass through unchanged; stale-while-revalidate serves are
     * marked `fresh: false` so clients can label their age. An explicit
     * refresh forwards `refresh: true` to the runner (bypassing the runner's
     * own snapshot cache too) and forces the hub fetch under the same 8s cap;
     * if that fetch fails while a last-good snapshot exists — e.g. the runner
     * went offline — the stale snapshot is served instead of an error.
     */
    async getAgentQuotas(machineId: string, options?: { refresh?: boolean }): ReturnType<RpcGateway['getAgentQuotas']> {
        if (options?.refresh === true) {
            try {
                const forced = await this.agentQuotasCache.getEntry(
                    machineId,
                    () => this.rpcGateway.getAgentQuotas(machineId, { refresh: true }),
                    undefined,
                    { force: true }
                )
                return forced.value
            } catch (error) {
                const stale = this.agentQuotasCache.peek(machineId)
                if (stale) {
                    return { ...(stale.value as AgentQuotasResponse), fresh: false }
                }
                throw error
            }
        }
        const entry = await this.agentQuotasCache.getEntry(
            machineId,
            () => this.rpcGateway.getAgentQuotas(machineId, {})
        )
        return entry.fresh ? entry.value : { ...entry.value, fresh: false }
    }

    /**
     * Last agent-quota snapshot without an RPC. Used when the hub-wide
     * automatic probe is off: a passive poll may show what the runner last
     * reported, but it must not spawn a probe. `null` means nothing has been
     * fetched since this hub process started.
     */
    peekAgentQuotas(machineId: string): AgentQuotasResponse | null {
        const entry = this.agentQuotasCache.peek(machineId)
        return entry ? { ...(entry.value as AgentQuotasResponse), fresh: false } : null
    }

    async listMachineDirectory(machineId: string, path: string, includeHidden?: boolean): Promise<RpcListDirectoryResponse> {
        return await this.rpcGateway.listMachineDirectory(machineId, path, includeHidden)
    }

    async getGitStatus(sessionId: string, cwd?: string): Promise<RpcCommandResponse> {
        try {
            return await this.rpcGateway.getGitStatus(sessionId, cwd)
        } catch (error) {
            return await this.withInactiveWorkspaceFallback(sessionId, error, ({ machineId, cwd: fallbackCwd }) =>
                this.rpcGateway.getWorkspaceGitStatus(machineId, { cwd: fallbackCwd })
            )
        }
    }

    async getGitDiffNumstat(sessionId: string, options: { cwd?: string; staged?: boolean }): Promise<RpcCommandResponse> {
        try {
            return await this.rpcGateway.getGitDiffNumstat(sessionId, options)
        } catch (error) {
            return await this.withInactiveWorkspaceFallback(sessionId, error, ({ machineId, cwd: fallbackCwd }) =>
                this.rpcGateway.getWorkspaceGitDiffNumstat(machineId, {
                    ...options,
                    cwd: fallbackCwd,
                })
            )
        }
    }

    async getGitDiffFile(sessionId: string, options: { cwd?: string; filePath: string; staged?: boolean }): Promise<RpcCommandResponse> {
        try {
            return await this.rpcGateway.getGitDiffFile(sessionId, options)
        } catch (error) {
            return await this.withInactiveWorkspaceFallback(sessionId, error, ({ machineId, cwd: fallbackCwd }) =>
                this.rpcGateway.getWorkspaceGitDiffFile(machineId, {
                    ...options,
                    cwd: fallbackCwd,
                })
            )
        }
    }

    async readSessionFile(sessionId: string, path: string, options?: { maxBytes?: number }): Promise<RpcReadFileResponse> {
        try {
            return options === undefined
                ? await this.rpcGateway.readSessionFile(sessionId, path)
                : await this.rpcGateway.readSessionFile(sessionId, path, options)
        } catch (error) {
            return await this.withInactiveWorkspaceFallback(sessionId, error, ({ machineId, cwd }) =>
                this.rpcGateway.readWorkspaceFile(machineId, { cwd, path, ...options })
            )
        }
    }

    async readGeneratedImage(
        sessionId: string,
        imageId: string,
        options?: { signal?: AbortSignal }
    ): Promise<RpcGeneratedImageResponse> {
        return await this.rpcGateway.readGeneratedImage(sessionId, imageId, options)
    }

    supportsBlobPush(sessionId: string): boolean {
        return this.rpcGateway.supportsBlobPush(sessionId)
    }

    requestBlobPush(
        sessionId: string,
        payload: Parameters<RpcGateway['requestBlobPush']>[1]
    ): boolean {
        return this.rpcGateway.requestBlobPush(sessionId, payload)
    }

    async listDirectory(sessionId: string, path: string): Promise<RpcListDirectoryResponse> {
        try {
            return await this.rpcGateway.listDirectory(sessionId, path)
        } catch (error) {
            return await this.withInactiveWorkspaceFallback(sessionId, error, ({ machineId, cwd }) =>
                this.rpcGateway.listWorkspaceDirectory(machineId, { cwd, path })
            )
        }
    }

    async statFiles(sessionId: string, paths: string[]): Promise<RpcStatFilesResponse> {
        try {
            return await this.rpcGateway.statFiles(sessionId, paths)
        } catch (error) {
            return await this.withInactiveWorkspaceFallback(sessionId, error, ({ machineId, cwd }) =>
                this.rpcGateway.statWorkspaceFiles(machineId, { cwd, paths })
            )
        }
    }

    async uploadFile(sessionId: string, filename: string, content: string, mimeType: string): Promise<RpcUploadFileResponse> {
        return await this.rpcGateway.uploadFile(sessionId, filename, content, mimeType)
    }

    async initChunkedUpload(sessionId: string, request: InitChunkedUploadRequest): Promise<InitChunkedUploadResponse> {
        return await this.rpcGateway.initChunkedUpload(sessionId, request)
    }

    async uploadFileChunk(sessionId: string, uploadId: string, index: number, content: string): Promise<UploadChunkResponse> {
        return await this.rpcGateway.uploadFileChunk(sessionId, uploadId, index, content)
    }

    async finalizeChunkedUpload(sessionId: string, uploadId: string): Promise<RpcUploadFileResponse> {
        return await this.rpcGateway.finalizeChunkedUpload(sessionId, uploadId)
    }

    async abortChunkedUpload(sessionId: string, uploadId: string): Promise<AbortChunkedUploadResponse> {
        return await this.rpcGateway.abortChunkedUpload(sessionId, uploadId)
    }

    async deleteUploadFile(sessionId: string, path: string): Promise<RpcDeleteUploadResponse> {
        return await this.rpcGateway.deleteUploadFile(sessionId, path)
    }

    async runRipgrep(sessionId: string, args: string[], cwd?: string, fileSearch?: FileSearchOptions): Promise<RpcCommandResponse> {
        try {
            return await this.rpcGateway.runRipgrep(sessionId, args, cwd, fileSearch)
        } catch (error) {
            return await this.withInactiveWorkspaceFallback(sessionId, error, ({ machineId, cwd: fallbackCwd }) =>
                this.rpcGateway.runWorkspaceRipgrep(machineId, { args, cwd: fallbackCwd, fileSearch })
            )
        }
    }

    async listSlashCommands(sessionId: string, agent: string): Promise<SlashCommandsResponse> {
        return await this.slashCommandsEnumeration.get(
            `${sessionId}|${agent}`,
            () => this.rpcGateway.listSlashCommands(sessionId, agent),
            (result) => result.success === true && Array.isArray(result.commands)
        )
    }

    async listSkills(sessionId: string, flavor?: string): Promise<{
        success: boolean
        skills?: Array<{ name: string; description?: string }>
        error?: string
    }> {
        return await this.skillsEnumeration.get(
            `${sessionId}|${flavor ?? ''}`,
            () => this.rpcGateway.listSkills(sessionId, flavor),
            (result) => result.success === true && Array.isArray(result.skills)
        )
    }

    async listAgyModelsForMachine(
        machineId: string,
        options?: { refresh?: boolean }
    ): Promise<RpcListAgyModelsResponse> {
        // An explicit refresh must actually hit the engine; bypass the cache
        // entirely. `machine-agy-models-changed` invalidates the entry via
        // handleRealtimeEvent so plain fetches revalidate too.
        if (options?.refresh === true) {
            return await this.rpcGateway.listAgyModelsForMachine(machineId, options)
        }
        return await this.modelListCache.get(
            `${machineId}|agy-models`,
            () => this.rpcGateway.listAgyModelsForMachine(machineId),
            SyncEngine.modelListCacheable
        ) as RpcListAgyModelsResponse
    }

    async listPiModelsForMachine(machineId: string): Promise<RpcListPiModelsResponse> {
        return await this.modelListCache.get(
            `${machineId}|pi-models`,
            () => this.rpcGateway.listPiModelsForMachine(machineId),
            SyncEngine.modelListCacheable
        ) as RpcListPiModelsResponse
    }

    async listPiModelsForSession(sessionId: string): Promise<RpcListPiModelsResponse> {
        return await this.modelListCache.get(
            `${sessionId}|pi-models`,
            () => this.rpcGateway.listPiModelsForSession(sessionId),
            SyncEngine.modelListCacheable
        ) as RpcListPiModelsResponse
    }

    async listClaudeModelsForMachine(machineId: string): Promise<RpcListClaudeModelsResponse> {
        const fromCatalog = await this.modelCatalog.listClaudeModels(machineId)
        if (fromCatalog) return fromCatalog
        return await this.modelListCache.get(
            `${machineId}|claude-models`,
            () => this.rpcGateway.listClaudeModelsForMachine(machineId),
            SyncEngine.modelListCacheable
        ) as RpcListClaudeModelsResponse
    }

    async listCodexModelsForMachine(machineId: string): Promise<RpcListCodexModelsResponse> {
        return await this.rpcGateway.listCodexModelsForMachine(machineId)
    }

    async listOpencodeModelVariantsForMachine(machineId: string, cwd?: string | null): Promise<RpcListOpencodeModelVariantsResponse> {
        return await this.rpcGateway.listOpencodeModelVariantsForMachine(machineId, cwd)
    }

    async listCodexModelsForSession(sessionId: string): Promise<RpcListCodexModelsResponse> {
        return await this.rpcGateway.listCodexModelsForSession(sessionId)
    }

    async listCodexSessionsForMachine(machineId: string, cwd?: string | null, sessionIds?: string[]) {
        return await this.rpcGateway.listCodexSessionsForMachine(machineId, cwd, sessionIds)
    }

    async listPiSessionsForMachine(machineId: string, cwd?: string | null, sessionIds?: string[]): Promise<RpcListPiSessionsResponse> {
        return await this.rpcGateway.listPiSessionsForMachine(machineId, cwd, sessionIds)
    }

    async listOpencodeSessionsForMachine(machineId: string, cwd?: string | null, sessionIds?: string[]): Promise<RpcListOpencodeSessionsResponse> {
        return await this.rpcGateway.listOpencodeSessionsForMachine(machineId, cwd, sessionIds)
    }

    async archiveCodexSessionForMachine(machineId: string, sessionId: string): Promise<RpcArchiveCodexSessionResponse> {
        return await this.rpcGateway.archiveCodexSessionForMachine(machineId, sessionId)
    }

    async listLocalSessionsForMachine(machineId: string, params: {
        flavor: LocalSessionFlavor
        cwd?: string | null
        sessionIds?: string[] | null
    }): Promise<ListLocalSessionsRpcResponse> {
        return await this.rpcGateway.listLocalSessionsForMachine(machineId, params)
    }

    async prepareCursorImportForMachine(
        machineId: string,
        uuid: string,
        workspacePath?: string | null
    ) {
        return await this.rpcGateway.prepareCursorImportForMachine(machineId, uuid, workspacePath)
    }

    async listCursorModelsForSession(sessionId: string): Promise<RpcListCursorModelsResponse> {
        return await this.rpcGateway.listCursorModelsForSession(sessionId)
    }

    async listCursorModelsForMachine(machineId: string): Promise<RpcListCursorModelsResponse> {
        return await this.rpcGateway.listCursorModelsForMachine(machineId)
    }

    async listOpencodeModelsForSession(sessionId: string): Promise<RpcListOpencodeModelsResponse> {
        return await this.rpcGateway.listOpencodeModelsForSession(sessionId)
    }

    async listOpencodeModelsForCwd(machineId: string, cwd: string): Promise<RpcListOpencodeModelsResponse> {
        return await this.rpcGateway.listOpencodeModelsForCwd(machineId, cwd)
    }

    async listGrokModelsForCwd(machineId: string, cwd: string): Promise<RpcListGrokModelsResponse> {
        return await this.rpcGateway.listGrokModelsForCwd(machineId, cwd)
    }

    async listGrokModelsForSession(sessionId: string): Promise<RpcListGrokModelsResponse> {
        return await this.rpcGateway.listGrokModelsForSession(sessionId)
    }

    async listDshModelsForMachine(machineId: string): Promise<RpcListDshModelsResponse> {
        const fromCatalog = await this.modelCatalog.listDshModels(machineId)
        if (fromCatalog) return fromCatalog
        return await this.modelListCache.get(
            `${machineId}|dsh-models`,
            () => this.rpcGateway.listDshModelsForMachine(machineId),
            SyncEngine.modelListCacheable
        ) as RpcListDshModelsResponse
    }

    async listDshModelsForSession(sessionId: string): Promise<RpcListDshModelsResponse> {
        const session = this.sessionCache.getSession(sessionId)
        const machineId = session?.metadata?.machineId
        // A session whose agent process predates the catalog switches models the way it always did.
        if (machineId && session.metadata?.capabilities?.modelCatalogLaunch === true) {
            // One still running in a process of an earlier build that the hub opens again on the installed build before a model
            // picked for it is applied — the same conditions as for that (`earlierDshProcess`), and only when nothing is under
            // way — has the list of the process that comes. One it would keep (on a machine where a new process may wait for a
            // permission someone has to give by hand, or one it has tried already) keeps the list of the one that runs: a model
            // listed is one a pick can put the session on.
            // A recycle on its way for this session is not raced: the list asked for now is the one the process that
            // comes will have, not the one of a process being ended.
            const onItsWay = this.inFlightDshRecycles.get(sessionId)
            if (onItsWay) await onItsWay.catch(() => false)
            const onItsWayRestart = this.restartInFlight?.get(sessionId)
            if (onItsWayRestart) await onItsWayRestart.catch(() => undefined)
            const current = this.sessionCache.getSession(sessionId) ?? session
            const replaced = current.active === true && current.agentState?.startingMode !== 'pty'
                && this.dshProcessMayBeEndedNow(current) && await this.earlierDshProcess(sessionId) !== null
            const fromCatalog = await this.modelCatalog.listDshModels(machineId, {
                model: current.model,
                modelSourceId: current.metadata?.modelSourceId,
                canRelay: replaced || current.metadata?.capabilities?.modelRelay === true,
                canBeside: replaced || current.metadata?.capabilities?.modelCatalogRoutes === true,
            })
            if (fromCatalog) {
                // The live process alone knows which model the session is on right now and which reasoning efforts it offers.
                const live = await this.rpcGateway.listDshModelsForSession(sessionId).catch(() => null)
                return {
                    ...fromCatalog,
                    ...(live?.currentModelId !== undefined ? { currentModelId: live.currentModelId } : {}),
                    ...(live?.effortOptions !== undefined ? { effortOptions: live.effortOptions } : {}),
                    ...(live?.currentEffortId !== undefined ? { currentEffortId: live.currentEffortId } : {}),
                }
            }
        }
        return await this.modelListCache.get(
            `${sessionId}|dsh-models`,
            () => this.rpcGateway.listDshModelsForSession(sessionId),
            SyncEngine.modelListCacheable
        ) as RpcListDshModelsResponse
    }

    async listHermesModelsForSession(sessionId: string): Promise<RpcListHermesModelsResponse> {
        return await this.modelListCache.get(
            `${sessionId}|hermes-models`,
            () => this.rpcGateway.listHermesModelsForSession(sessionId),
            SyncEngine.modelListCacheable
        ) as RpcListHermesModelsResponse
    }

    async listZcodeModelsForSession(sessionId: string): Promise<RpcListZcodeModelsResponse> {
        return await this.modelListCache.get(
            `${sessionId}|zcode-models`,
            () => this.rpcGateway.listZcodeModelsForSession(sessionId),
            SyncEngine.modelListCacheable
        ) as RpcListZcodeModelsResponse
    }

    async listGrokReasoningEffortOptionsForSession(sessionId: string): Promise<RpcListGrokReasoningEffortOptionsResponse> {
        return await this.rpcGateway.listGrokReasoningEffortOptionsForSession(sessionId)
    }

    async listCopilotModelsForCwd(machineId: string, cwd: string): Promise<RpcListCopilotModelsResponse> {
        return await this.rpcGateway.listCopilotModelsForCwd(machineId, cwd)
    }

    async listCopilotReasoningEffortOptionsForSession(sessionId: string): Promise<CopilotReasoningEffortResponse> {
        return await this.rpcGateway.listCopilotReasoningEffortOptionsForSession(sessionId)
    }

    async listCopilotModelsForSession(sessionId: string): Promise<RpcListCopilotModelsResponse> {
        return await this.rpcGateway.listCopilotModelsForSession(sessionId)
    }

    async listKimiModelsForCwd(machineId: string, cwd: string): Promise<RpcListKimiModelsResponse> {
        return await this.rpcGateway.listKimiModelsForCwd(machineId, cwd)
    }

    async listKimiReasoningEffortOptionsForSession(sessionId: string): Promise<KimiReasoningEffortResponse> {
        return await this.rpcGateway.listKimiReasoningEffortOptionsForSession(sessionId)
    }

    async listKimiModelsForSession(sessionId: string): Promise<RpcListKimiModelsResponse> {
        return await this.rpcGateway.listKimiModelsForSession(sessionId)
    }

    /** Generic Pi RPC — delegates to rpcGateway.callPiRpc. */
    async callPiRpc<T = unknown>(sessionId: string, method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
        return await this.rpcGateway.callPiRpc<T>(sessionId, method, params, timeoutMs)
    }

    async listOpencodeReasoningEffortOptionsForSession(sessionId: string): Promise<RpcListOpencodeReasoningEffortOptionsResponse> {
        return await this.rpcGateway.listOpencodeReasoningEffortOptionsForSession(sessionId)
    }
}
