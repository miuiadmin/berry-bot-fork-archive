/**
 * WebSocket client for machine/runner communication with hapi-hub
 */

import { io, type Socket } from 'socket.io-client'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { logger } from '@/ui/logger'
import { DshHistoricalForkRequestSchema, ForkArchivedCodexRequestSchema } from '@hapi/protocol/apiTypes'
import { configuration } from '@/configuration'
import { DeleteNativeMessagesRpcRequestSchema, type ClientToServerEvents, type DeleteMessagesRpcResponse, type ServerToClientEvents, type Update, type UpdateMachineBody } from '@hapi/protocol'
import {
    ArchiveCodexSessionRpcRequestSchema,
    ListCodexSessionsRpcRequestSchema,
    ListOpencodeSessionsRpcRequestSchema,
    ListPiSessionsRpcRequestSchema,
    PrepareCursorImportRpcRequestSchema,
    type ArchiveCodexSessionRpcResponse,
    type AgentAvailabilityResponse,
    type AgentQuotasRequest,
    type AgentQuotasResponse,
    type ListCodexSessionsRpcResponse,
    type ListOpencodeSessionsRpcResponse,
    type ListPiSessionsRpcResponse,
    type MachineDirectoryEntry,
    type MachineListDirectoryResponse,
    type PathExistsResponse,
    type PrepareCursorImportRpcResponse
} from '@hapi/protocol/apiTypes'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { machineSocketReconnectOptions } from './socketReconnect'
import {
    HubEntryManager,
    DEFAULT_FAILOVER_AFTER,
    DEFAULT_PRIMARY_PROBE_INTERVAL_MS,
    DEFAULT_SOCKET_CONNECT_TIMEOUT_MS,
    SystemWakeDetector,
    WAKE_GRACE_WINDOW_MS,
    activeHubEntryFilePath,
    buildHubEntryRotation,
    normalizeHubEntryUrl,
    resolveFailoverThreshold,
} from './hubEntryManager'
import { RUNNER_CAPABILITIES } from '@hapi/protocol'
import type { RunnerState, Machine, MachineMetadata } from './types'
import { RunnerStateSchema, MachineMetadataSchema } from './types'
import { getInstalledCliMtimeMs } from '@/runner/controlClient'
import { withRetry } from '@/utils/time'
import { getInvokedCwd } from '@/utils/invokedCwd'
import { RpcHandlerManager } from './rpc/RpcHandlerManager'
import { registerCommonHandlers } from '../modules/common/registerCommonHandlers'
import { registerWorkspaceFileHandlers } from '../modules/common/workspaceFileHandlers'
import { registerBotHomeHandlers } from '../modules/common/botHomeHandlers'
import { setAgyCatalogChangeListener } from '../modules/common/agyModels'
import {
    listOpencodeModelsForCwd,
    type ListOpencodeModelsForCwdRequest,
    type ListOpencodeModelsForCwdResponse
} from '../modules/common/opencodeModels'
import {
    listOpencodeModelVariants,
    type ListOpencodeModelVariantsResponse
} from '../modules/common/opencodeModelVariants'
import {
    listGrokModelsForCwd,
    type ListGrokModelsForCwdRequest,
    type ListGrokModelsForCwdResponse
} from '../modules/common/grokModels'
import {
    listDshModelsForMachine,
    type ListDshModelsForMachineResponse
} from '../modules/common/dshModels'
import {
    listCopilotModelsForCwd,
    type ListCopilotModelsForCwdRequest,
    type ListCopilotModelsForCwdResponse
} from '../modules/common/copilotModels'
import {
    listKimiModelsForCwd,
    type ListKimiModelsForCwdRequest,
    type ListKimiModelsForCwdResponse
} from '../modules/common/kimiModels'
import type { SpawnSessionOptions, SpawnSessionResult } from '../modules/common/rpcTypes'
import { applyVersionedAck } from './versionedUpdate'
import {
    archiveLocalCodexSession,
    listLocalCodexSessionSummaries,
    listLocalCodexSessionsWithMessagesByIds
} from '../modules/common/codexSessions'
import { listLocalPiSessionSummaries, listLocalPiSessionsWithMessagesByIds } from '../modules/common/piSessions'
import { listLocalOpencodeSessionSummaries, listLocalOpencodeSessionsWithMessagesByIds } from '../modules/common/opencodeSessions'
import { registerLocalSessionHandlers } from '../modules/common/localSessions/rpcHandlers'
import { registerLocalSessionSource } from '../modules/common/localSessions/registry'
import { codexLocalSessionSource } from '../modules/common/localSessions/sources/codex'
import { piLocalSessionSource } from '../modules/common/localSessions/sources/pi'
import { opencodeLocalSessionSource } from '../modules/common/localSessions/sources/opencode'
import { claudeLocalSessionSource } from '../modules/common/localSessions/sources/claude'
import { dshLocalSessionSource } from '../modules/common/localSessions/sources/dsh'
import { cursorLocalSessionSource } from '../modules/common/localSessions/sources/cursor'
import { buildSocketIoExtraHeaderOptions } from './hubExtraHeaders'
import { collectMachineHealth } from '@/utils/machineHealth'
import { inspectCursorChatStore } from '@/cursor/cursorChatStoreStatus'
import { homedir } from 'node:os'
import type { CursorChatStoreStatus } from '@hapi/protocol/apiTypes'
import { MachinePathPolicy } from './machinePathPolicy'
import { getAgentAvailabilityResponse } from '@/agent/agentAvailability'
import {
    QueryUsageRequestSchema,
    SaveUsageQuerySettingsRequestSchema,
    TestUsageQueryRequestSchema,
    UsageQueryAgentRequestSchema
} from '@hapi/protocol/usageQuery'
import { UsageQueryService } from '@/usageQuery/service'
import { AgentModelConfigService } from '@/agentModelConfig/service'
import { collectModelSetup } from '@/agentModelConfig/collect'
import { probeModelSources } from '@/agentModelConfig/probe'
import { currentSetupFingerprint, setupFiles, startSetupFingerprintWatcher } from '@/agentModelConfig/setupFingerprint'
import { startRunnerRelay, type RunnerRelay } from '@/modelRelay/runnerRelay'
import { MachineKeyStore } from '@/modelRelay/machineKeys'
import { isLaunchPlan } from '@/agentModelConfig/launchResolution'
import type { InspectAgentModelConfigResponse, MachineAgentModelConfigReport } from '@hapi/protocol/agentModelConfig'
import {
    type CollectModelSetupRequest,
    type CollectModelSetupResponse,
    type CollectModelSetupV2Response,
    type CollectModelSetupV3Response,
    type ProbeModelSourcesRequest,
    type ProbeModelSourcesResponse,
} from '@hapi/protocol/modelCatalog'
import { getAgentQuotasResponse } from '@/agent/agentQuotas'

export { normalizeWindowsDriveRoot } from './machinePathPolicy'

type MachineRpcHandlers = {
    spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>
    stopSession: (
        sessionId: string,
        opts?: { processStartMarker?: string }
    ) => Promise<'stopped' | 'already_gone' | 'still_alive' | 'unknown'>
    requestShutdown: () => void
}

interface PathExistsRequest {
    paths: string[]
}

interface ListMachineDirectoryRequest {
    path: string
    includeHidden?: boolean
}

interface CursorChatStoreStatusRequest {
    workspacePath: string
    cursorSessionId: string
    homeDir?: string
}

function workspaceRootsEqual(left?: string[], right?: string[]): boolean {
    const normalizedLeft = left ?? []
    const normalizedRight = right ?? []
    if (normalizedLeft.length !== normalizedRight.length) {
        return false
    }

    return normalizedLeft.every((value, index) => value === normalizedRight[index])
}

function formatWorkspaceRoots(paths?: string[]): string {
    return paths?.length ? paths.join(', ') : '(none)'
}

export {
    DEFAULT_FAILOVER_AFTER,
    buildHubEntryRotation,
    resolveFailoverThreshold,
}

/** Out-of-band `/health` probe interval (ms) while dwelling on a fallback hub entry. */
export const PRIMARY_ENTRY_PROBE_INTERVAL_MS = DEFAULT_PRIMARY_PROBE_INTERVAL_MS

/** @deprecated Backward-compatible alias for `PRIMARY_ENTRY_PROBE_INTERVAL_MS`. */
export const PRIMARY_ENTRY_RETRY_DELAY_MS = DEFAULT_PRIMARY_PROBE_INTERVAL_MS
const MACHINE_UPDATE_ACK_TIMEOUT_MS = 5_000
/**
 * How long an update of the machine's metadata or state is kept up, at most,
 * when no deadline is given for it. One attempt may wait
 * `MACHINE_UPDATE_ACK_TIMEOUT_MS` for the hub's acknowledgement, and a hub
 * that is away makes an attempt fail at once: without a deadline of its own
 * the update would be tried again every quarter of a second to a second for as
 * long as the runner runs, once per call made (the keepalive makes one
 * whenever this machine's CLI changed under it). Half a minute is longer than
 * the hub takes to come back. An update given up is not lost for good where it
 * matters: the runner's state is sent again whenever its own socket connects.
 */
export const MACHINE_UPDATE_DEADLINE_MS = 30_000

export class ApiMachineClient {
    private socket!: Socket<ServerToClientEvents, ClientToServerEvents>
    private keepAliveInterval: NodeJS.Timeout | null = null
    private keepAliveStartTimeout: ReturnType<typeof setTimeout> | null = null
    private readonly injectedHubEntryManager?: HubEntryManager
    private readonly primaryProbeFetch?: typeof globalThis.fetch
    private readonly persistActiveHubEntry: boolean
    private readonly updateDeadlineMs: number
    private readonly isRelaySuperseded?: () => boolean
    private readonly wakeDetector: SystemWakeDetector
    private hubEntryManager: HubEntryManager | null = null
    private ownsHubEntryManager = false
    private hubEntryUnsubscribe: (() => void) | null = null
    private initialRelayEntry: string
    private rpcHandlerManager: RpcHandlerManager
    private readonly usageQueryService: UsageQueryService
    private readonly agentModelConfigService: AgentModelConfigService
    private modelConfigReportRefresh: Promise<void> | null = null

    private readonly pathPolicy: MachinePathPolicy

    /** This machine's keys, in memory: to try gateways from here, and to answer other machines' sessions. */
    private readonly keyStore = new MachineKeyStore()
    /** The socket to the hub over which this runner answers, for sessions elsewhere, calls to gateways this machine holds keys for. */
    /**
     * What this client asks of its relay socket — the one over which it answers, for sessions
     * elsewhere, calls to gateways this machine holds keys for. Two hooks, one from each side of
     * the merge, and both are used:
     * - `hubSocket(event, entry)`: the runner's own socket to the hub did this just now, on `entry`.
     *   The relay socket follows it — it is opened again at once when the runner's socket is back
     *   while a retry of the relay's own was waiting, and on another entry when the runner's is on one.
     * - `reconnect()`: the hub entry changed (`HubEntryManager.onChange` → `rebuildSocket`); the
     *   relay socket is opened again on the entry the runner is on now. Optional in the type only
     *   so that a relay without it still fits; `runnerRelay.ts` has it.
     */
    private relay: Pick<RunnerRelay, 'stop' | 'connected' | 'hubSocket'> & { reconnect?: () => void } | null = null
    /** Aborted on shutdown() so in-flight versioned state/metadata writes never hang exit. */
    private readonly shutdownAbortController = new AbortController()

    /** The hub entry this runner's own socket is on just now: the primary, or a fallback it rotated to. */
    currentHubEntry(): string {
        return this.hubEntryManager?.getActiveBaseUrl()
            ?? this.injectedHubEntryManager?.getActiveBaseUrl()
            ?? normalizeHubEntryUrl(configuration.apiUrl)
    }

    getHubEntryManager(): HubEntryManager | null {
        return this.hubEntryManager ?? this.injectedHubEntryManager ?? null
    }

    constructor(
        private readonly token: string,
        private readonly machine: Machine,
        private readonly workspaceRoots?: string[],
        private readonly getAliveSessionIds?: () => string[],
        private readonly onSessionWake?: (sessionId: string) => void,
        deps: {
            agentModelConfigService?: AgentModelConfigService
            collectModelSetup?: (params: unknown) => Promise<CollectModelSetupV3Response | CollectModelSetupV2Response | CollectModelSetupResponse>
            probeModelSources?: (params: unknown) => Promise<ProbeModelSourcesResponse>
            isRelaySuperseded?: () => boolean
            hubEntryManager?: HubEntryManager
            primaryProbeFetch?: typeof globalThis.fetch
            persistActiveHubEntry?: boolean
            /** How long an update of the machine's metadata or state is kept up when no deadline is given for it (`MACHINE_UPDATE_DEADLINE_MS`; tests pass a shorter one). */
            updateDeadlineMs?: number
        } = {}
    ) {
        this.injectedHubEntryManager = deps.hubEntryManager
        this.primaryProbeFetch = deps.primaryProbeFetch
        this.persistActiveHubEntry = deps.persistActiveHubEntry ?? false
        this.updateDeadlineMs = deps.updateDeadlineMs ?? MACHINE_UPDATE_DEADLINE_MS
        this.isRelaySuperseded = deps.isRelaySuperseded
        this.wakeDetector = new SystemWakeDetector({
            onWake: () => {
                this.hubEntryManager?.enterWakeGraceWindow(WAKE_GRACE_WINDOW_MS)
            }
        })
        this.initialRelayEntry = this.currentHubEntry()

        this.pathPolicy = new MachinePathPolicy({
            workspaceRoots,
        })

        this.rpcHandlerManager = new RpcHandlerManager({
            scopePrefix: this.machine.id,
            logger: (msg, data) => logger.debug(msg, data)
        })
        this.usageQueryService = new UsageQueryService({
            settingsFile: join(configuration.happyHomeDir, 'usage-query.json')
        })
        // Tests pass their own so nothing resolves a real file path.
        this.agentModelConfigService = deps.agentModelConfigService ?? new AgentModelConfigService({
            baseDir: join(configuration.happyHomeDir, 'agent-model-config')
        })

        registerCommonHandlers(this.rpcHandlerManager, getInvokedCwd())
        registerWorkspaceFileHandlers(this.rpcHandlerManager, {
            resolveForCheck: (path) => this.pathPolicy.resolveForCheck(path),
            isWithinSpawnRoots: (path) => this.pathPolicy.isWithinSpawnRoots(path),
        })
        // Machine-level: create a bot's home folder under the same path policy.
        registerBotHomeHandlers(this.rpcHandlerManager, {
            resolveForCheck: (path) => this.pathPolicy.resolveForCheck(path),
            isWithinSpawnRoots: (path) => this.pathPolicy.isWithinSpawnRoots(path),
        })

        // Only the machine daemon answers `<machineId>:listAgyModels`, so it is
        // the one process that can tell the hub its catalog moved.
        setAgyCatalogChangeListener(() => {
            this.socket.emit('machine-agy-models-changed', { machineId: this.machine.id })
        })

        this.rpcHandlerManager.registerHandler<unknown, AgentAvailabilityResponse>(
            RPC_METHODS.AgentAvailability,
            async () => getAgentAvailabilityResponse()
        )

        this.rpcHandlerManager.registerHandler(
            RPC_METHODS.ApplyAgentModelConfig,
            async (params) => {
                return await this.agentModelConfigService.apply(params)
            }
        )

        this.rpcHandlerManager.registerHandler<unknown, InspectAgentModelConfigResponse>(
            RPC_METHODS.InspectAgentModelConfig,
            async () => {
                return await this.agentModelConfigService.inspect()
            }
        )

        this.rpcHandlerManager.registerHandler<CollectModelSetupRequest | undefined, CollectModelSetupV3Response | CollectModelSetupV2Response | CollectModelSetupResponse>(
            RPC_METHODS.CollectModelSetup,
            async (params) => {
                if (deps.collectModelSetup) {
                    return await deps.collectModelSetup(params)
                }
                return await collectModelSetup(params)
            }
        )

        this.rpcHandlerManager.registerHandler<ProbeModelSourcesRequest, ProbeModelSourcesResponse>(
            RPC_METHODS.ProbeModelSources,
            async (params) => {
                if (deps.probeModelSources) {
                    return await deps.probeModelSources(params)
                }
                    return await probeModelSources(params, { keys: this.keyStore })
            }
        )

        // The fingerprint of this machine's setup files, recomputed in the background (the heartbeat never waits on the disk).
        startSetupFingerprintWatcher(setupFiles())
        // Calls between runners: this runner answers, for sessions elsewhere, calls to the gateways its
        // own machine holds keys for. The keys stay in this process.
        this.relay = startRunnerRelay({
            machineId: this.machine.id,
            keys: this.keyStore,
            hubEntry: () => this.currentHubEntry(),
            // The hub's /health, asked plainly: a hub from before calls between runners is left alone until it says otherwise.
            healthFetch: (url, signal) => fetch(url, { signal }),
            ...(deps.isRelaySuperseded ? { isSuperseded: deps.isRelaySuperseded } : {})
        })

        this.rpcHandlerManager.registerHandler(
            RPC_METHODS.UsageQueryGetSettings,
            async (params) => {
                const parsed = UsageQueryAgentRequestSchema.parse(params)
                return await this.usageQueryService.getSettings(parsed.agent)
            }
        )

        this.rpcHandlerManager.registerHandler(
            RPC_METHODS.UsageQuerySaveSettings,
            async (params) => {
                const parsed = SaveUsageQuerySettingsRequestSchema.parse(params)
                return await this.usageQueryService.saveSettings(parsed.agent, parsed)
            }
        )

        this.rpcHandlerManager.registerHandler(
            RPC_METHODS.UsageQueryTest,
            async (params) => {
                const parsed = TestUsageQueryRequestSchema.parse(params)
                return await this.usageQueryService.test(parsed.agent, parsed.template)
            }
        )

        this.rpcHandlerManager.registerHandler(
            RPC_METHODS.UsageQuery,
            async (params) => {
                const parsed = QueryUsageRequestSchema.parse(params)
                return await this.usageQueryService.query(parsed.agent, parsed.force === true)
            }
        )

        this.rpcHandlerManager.registerHandler<AgentQuotasRequest, AgentQuotasResponse>(
            RPC_METHODS.AgentQuotas,
            async (params) => await getAgentQuotasResponse({ refresh: params?.refresh === true })
        )

        this.rpcHandlerManager.registerHandler<PathExistsRequest, PathExistsResponse>(RPC_METHODS.PathExists, async (params) => {
            const rawPaths = Array.isArray(params?.paths) ? params.paths : []
            const uniquePaths = Array.from(new Set(rawPaths.filter((path): path is string => typeof path === 'string')))
            const exists: Record<string, boolean> = {}
            const outsideWorkspaceRoots: string[] = []

            await Promise.all(uniquePaths.map(async (path) => {
                const trimmed = path.trim()
                if (!trimmed) return
                const resolved = await this.pathPolicy.resolveForCheck(trimmed)
                if (!this.pathPolicy.isWithinSpawnRoots(resolved)) {
                    exists[trimmed] = false
                    outsideWorkspaceRoots.push(trimmed)
                    return
                }
                try {
                    const stats = await stat(resolved)
                    exists[trimmed] = stats.isDirectory()
                } catch {
                    exists[trimmed] = false
                }
            }))

            return {
                exists,
                ...(outsideWorkspaceRoots.length > 0 ? { outsideWorkspaceRoots } : {}),
            }
        })

        this.rpcHandlerManager.registerHandler<CursorChatStoreStatusRequest, CursorChatStoreStatus>(
            RPC_METHODS.CursorChatStoreStatus,
            async (params) => {
                const recordedHome = typeof params?.homeDir === 'string' ? params.homeDir.trim() : ''
                return await inspectCursorChatStore({
                    home: recordedHome || homedir(),
                    workspacePath: typeof params?.workspacePath === 'string' ? params.workspacePath : '',
                    cursorSessionId: typeof params?.cursorSessionId === 'string' ? params.cursorSessionId : ''
                })
            }
        )

        this.rpcHandlerManager.registerHandler<ListMachineDirectoryRequest, MachineListDirectoryResponse>(RPC_METHODS.ListMachineDirectory, async (params) => {
            const rawPath = typeof params?.path === 'string' ? params.path.trim() : ''
            if (!rawPath) {
                return { success: false, error: 'Path is required' }
            }

            const includeHidden = params?.includeHidden === true

            const targetPath = await this.pathPolicy.resolveForCheck(rawPath)
            if (!this.pathPolicy.isWithinBrowseRoots(targetPath)) {
                return { success: false, error: 'Path is outside workspace roots' }
            }

            try {
                const dirStat = await stat(targetPath)
                if (!dirStat.isDirectory()) {
                    return { success: false, error: 'Path is not a directory' }
                }

                const dirEntries = await readdir(targetPath, { withFileTypes: true })
                const entries: MachineDirectoryEntry[] = []

                await Promise.all(dirEntries.map(async (entry) => {
                    if (!includeHidden && entry.name.startsWith('.')) return

                    const fullPath = join(targetPath, entry.name)
                    const resolvedEntryPath = entry.isSymbolicLink()
                        ? await this.pathPolicy.resolveForCheck(fullPath)
                        : fullPath
                    if (!this.pathPolicy.isWithinBrowseRoots(resolvedEntryPath)) return
                    const stats = await stat(resolvedEntryPath).catch(() => undefined)
                    let type: 'file' | 'directory' | 'other' = 'other'
                    let isGitRepo = false

                    if (entry.isDirectory() || stats?.isDirectory()) {
                        type = 'directory'
                        try {
                            const gitStat = await stat(join(resolvedEntryPath, '.git'))
                            isGitRepo = gitStat.isDirectory() || gitStat.isFile()
                        } catch {
                            // not a git repo
                        }
                    } else if (entry.isFile() || stats?.isFile()) {
                        type = 'file'
                    }

                    entries.push({ name: entry.name, type, size: stats?.size, modified: stats?.mtime.getTime(), isGitRepo })
                }))

                entries.sort((a, b) => {
                    if (a.type === 'directory' && b.type !== 'directory') return -1
                    if (a.type !== 'directory' && b.type === 'directory') return 1
                    return a.name.localeCompare(b.name)
                })

                return { success: true, entries }
            } catch (error) {
                return { success: false, error: error instanceof Error ? error.message : 'Failed to list directory' }
            }
        })

        // OpenCode model discovery spawns an `opencode acp` subprocess scoped to the
        // requested cwd, so it must obey the same workspace-root containment as
        // `list-directory` and `spawn-happy-session`. Re-register the handler that
        // `registerCommonHandlers` installed unguarded with a guarded version that
        // resolves symlinks and rejects paths outside the configured root before
        // delegating to the lower-level probe. This intentionally overwrites the
        // earlier registration on the same scoped method name.
        this.rpcHandlerManager.registerHandler<ListOpencodeModelsForCwdRequest, ListOpencodeModelsForCwdResponse>(
            RPC_METHODS.ListOpencodeModelsForCwd,
            async (params) => {
                const rawCwd = typeof params?.cwd === 'string' ? params.cwd.trim() : ''
                if (!rawCwd) {
                    return { success: false, error: 'cwd is required' }
                }

                const resolvedCwd = await this.pathPolicy.resolveForCheck(rawCwd)
                if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                    return { success: false, error: 'Path is outside workspace roots' }
                }

                return await listOpencodeModelsForCwd(resolvedCwd)
            }
        )

        this.rpcHandlerManager.registerHandler<{ cwd?: string | null }, ListOpencodeModelVariantsResponse>(
            RPC_METHODS.ListOpencodeModelVariants,
            async (params) => {
                const rawCwd = typeof params?.cwd === 'string' ? params.cwd.trim() : ''
                if (!rawCwd) {
                    return { success: false, error: 'cwd is required' }
                }

                const resolvedCwd = await this.pathPolicy.resolveForCheck(rawCwd)
                if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                    return { success: false, error: 'Path is outside workspace roots' }
                }

                return await listOpencodeModelVariants({ cwd: resolvedCwd })
            }
        )

        this.rpcHandlerManager.registerHandler<ListGrokModelsForCwdRequest, ListGrokModelsForCwdResponse>(
            RPC_METHODS.ListGrokModelsForCwd,
            async (params) => {
                const rawCwd = typeof params?.cwd === 'string' ? params.cwd.trim() : ''
                if (!rawCwd) return { success: false, error: 'cwd is required' }

                const resolvedCwd = await this.pathPolicy.resolveForCheck(rawCwd)
                if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                    return { success: false, error: 'Path is outside workspace roots' }
                }

                return await listGrokModelsForCwd(resolvedCwd)
            }
        )

        // DSH models are machine-global, so unlike the cwd-scoped probes above
        // this handler takes no parameters.
        this.rpcHandlerManager.registerHandler<undefined, ListDshModelsForMachineResponse>(
            RPC_METHODS.ListDshModelsForMachine,
            async () => {
                return await listDshModelsForMachine()
            }
        )

        this.rpcHandlerManager.registerHandler<ListCopilotModelsForCwdRequest, ListCopilotModelsForCwdResponse>(
            RPC_METHODS.ListCopilotModelsForCwd,
            async (params) => {
                const rawCwd = typeof params?.cwd === 'string' ? params.cwd.trim() : ''
                if (!rawCwd) return { success: false, error: 'cwd is required' }

                const resolvedCwd = await this.pathPolicy.resolveForCheck(rawCwd)
                if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                    return { success: false, error: 'Path is outside workspace roots' }
                }

                return await listCopilotModelsForCwd(resolvedCwd)
            }
        )

        this.rpcHandlerManager.registerHandler<ListKimiModelsForCwdRequest, ListKimiModelsForCwdResponse>(
            RPC_METHODS.ListKimiModelsForCwd,
            async (params) => {
                const rawCwd = typeof params?.cwd === 'string' ? params.cwd.trim() : ''
                if (!rawCwd) return { success: false, error: 'cwd is required' }

                const resolvedCwd = await this.pathPolicy.resolveForCheck(rawCwd)
                if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                    return { success: false, error: 'Path is outside workspace roots' }
                }

                return await listKimiModelsForCwd(resolvedCwd)
            }
        )

        this.rpcHandlerManager.registerHandler<unknown, ListCodexSessionsRpcResponse>(
            RPC_METHODS.ListCodexSessions,
            async (params) => {
                const parsed = ListCodexSessionsRpcRequestSchema.safeParse(params)
                if (!parsed.success) return { success: false, error: 'Invalid Codex sessions request' }
                const rawCwd = typeof parsed.data.cwd === 'string' ? parsed.data.cwd.trim() : ''
                if (rawCwd) {
                    const resolvedCwd = await this.pathPolicy.resolveForCheck(rawCwd)
                    if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                        return { success: false, error: 'Path is outside workspace roots' }
                    }
                }
                const requestedIds = parsed.data.sessionIds
                    ? new Set(parsed.data.sessionIds)
                    : null
                const allSessions = requestedIds
                    ? listLocalCodexSessionsWithMessagesByIds(requestedIds)
                    : listLocalCodexSessionSummaries()
                const sessions = []
                for (const session of allSessions) {
                    if (await this.isLocalSessionWithinWorkspaceRoots(session)) {
                        sessions.push(session)
                    }
                }
                return { success: true, sessions }
            }
        )

        this.rpcHandlerManager.registerHandler<unknown, ArchiveCodexSessionRpcResponse>(
            RPC_METHODS.ArchiveCodexSession,
            async (params) => {
                const parsed = ArchiveCodexSessionRpcRequestSchema.safeParse(params)
                if (!parsed.success) return { success: false, error: 'Invalid Codex archive request' }
                const sessionId = parsed.data.sessionId.trim()
                return await archiveLocalCodexSession(sessionId, {
                    canArchive: (session) => this.isLocalSessionWithinWorkspaceRoots(session)
                })
            }
        )

        this.rpcHandlerManager.registerHandler<unknown, ListPiSessionsRpcResponse>(
            RPC_METHODS.ListPiSessions,
            async (params) => {
                const parsed = ListPiSessionsRpcRequestSchema.safeParse(params)
                if (!parsed.success) return { success: false, error: 'Invalid Pi sessions request' }
                const rawCwd = typeof parsed.data.cwd === 'string' ? parsed.data.cwd.trim() : ''
                if (rawCwd) {
                    const resolvedCwd = await this.pathPolicy.resolveForCheck(rawCwd)
                    if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                        return { success: false, error: 'Path is outside workspace roots' }
                    }
                }
                const requestedIds = parsed.data.sessionIds ? new Set(parsed.data.sessionIds) : null
                const allSessions = requestedIds
                    ? listLocalPiSessionsWithMessagesByIds(requestedIds)
                    : listLocalPiSessionSummaries()
                const sessions = []
                for (const session of allSessions) {
                    if (await this.isLocalSessionWithinWorkspaceRoots(session)) sessions.push(session)
                }
                return { success: true, sessions }
            }
        )

        this.rpcHandlerManager.registerHandler<unknown, ListOpencodeSessionsRpcResponse>(
            RPC_METHODS.ListOpencodeSessions,
            async (params) => {
                const parsed = ListOpencodeSessionsRpcRequestSchema.safeParse(params)
                if (!parsed.success) return { success: false, error: 'Invalid Opencode sessions request' }
                const rawCwd = typeof parsed.data.cwd === 'string' ? parsed.data.cwd.trim() : ''
                if (rawCwd) {
                    const resolvedCwd = await this.pathPolicy.resolveForCheck(rawCwd)
                    if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                        return { success: false, error: 'Path is outside workspace roots' }
                    }
                }
                const requestedIds = parsed.data.sessionIds ? new Set(parsed.data.sessionIds) : null
                let allSessions
                try {
                    allSessions = requestedIds
                        ? await listLocalOpencodeSessionsWithMessagesByIds(requestedIds)
                        : await listLocalOpencodeSessionSummaries()
                } catch (error) {
                    return { success: false, error: error instanceof Error ? error.message : 'Failed to read local OpenCode sessions' }
                }
                const sessions = []
                for (const session of allSessions) {
                    if (await this.isLocalSessionWithinWorkspaceRoots(session)) sessions.push(session)
                }
                return { success: true, sessions }
            }
        )

        for (const source of [
            codexLocalSessionSource,
            piLocalSessionSource,
            opencodeLocalSessionSource,
            claudeLocalSessionSource,
            dshLocalSessionSource,
            cursorLocalSessionSource
        ]) {
            registerLocalSessionSource(source)
        }
        registerLocalSessionHandlers({
            registerHandler: (method, handler) => this.rpcHandlerManager.registerHandler(method, handler),
            resolveForCheck: (path) => this.pathPolicy.resolveForCheck(path),
            isWithinSpawnRoots: (path) => this.pathPolicy.isWithinSpawnRoots(path),
            isSessionWithinWorkspaceRoots: (session) => this.isLocalSessionWithinWorkspaceRoots(session)
        })

        this.rpcHandlerManager.registerHandler<unknown, PrepareCursorImportRpcResponse>(
            RPC_METHODS.PrepareCursorImport,
            async (params) => {
                const parsed = PrepareCursorImportRpcRequestSchema.safeParse(params)
                if (!parsed.success) {
                    const rawUuid = typeof (params as Record<string, unknown> | null)?.uuid === 'string'
                        ? String((params as Record<string, unknown>).uuid).trim() || 'invalid'
                        : 'invalid'
                    return {
                        success: false,
                        uuid: rawUuid,
                        reason: 'internal_error',
                        message: 'Invalid Cursor import prepare request',
                        durationMs: 0
                    }
                }
                const workspacePath = typeof parsed.data.workspacePath === 'string' ? parsed.data.workspacePath.trim() : ''
                if (workspacePath) {
                    const resolvedCwd = await this.pathPolicy.resolveForCheck(workspacePath)
                    if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                        return {
                            success: false,
                            uuid: parsed.data.uuid,
                            reason: 'internal_error',
                            message: 'Path is outside workspace roots',
                            durationMs: 0
                        }
                    }
                }
                // Dynamic import: cursorImportSessions pulls bun:sqlite off the apiMachine hot path.
                const { prepareCursorImportOnDisk } = await import('../modules/common/cursorImportSessions')
                const prepared = await prepareCursorImportOnDisk({
                    uuid: parsed.data.uuid.trim(),
                    workspacePath: parsed.data.workspacePath ?? null,
                    home: homedir()
                })
                // Prepare may resolve cwd from ACP meta when the request omitted
                // workspacePath — re-gate the final path against spawn roots.
                if (prepared.success === true) {
                    const resolvedCwd = await this.pathPolicy.resolveForCheck(prepared.workspacePath)
                    if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                        return {
                            success: false,
                            uuid: prepared.uuid,
                            reason: 'internal_error',
                            message: 'Path is outside workspace roots',
                            durationMs: prepared.durationMs
                        }
                    }
                }
                return prepared
            }
        )
    }

    private async isLocalSessionWithinWorkspaceRoots(session: { cwd?: string | null }): Promise<boolean> {
        if (!this.pathPolicy.hasWorkspaceRoots()) return true
        const cwd = session.cwd?.trim()
        if (!cwd) return false
        const resolvedCwd = await this.pathPolicy.resolveForCheck(cwd)
        return this.pathPolicy.isWithinSpawnRoots(resolvedCwd)
    }

    setRPCHandlers({ spawnSession, stopSession, requestShutdown }: MachineRpcHandlers): void {
        this.rpcHandlerManager.registerHandler(RPC_METHODS.DshHistoricalFork, async (raw: unknown) => {
            const parsed = DshHistoricalForkRequestSchema.safeParse(raw)
            if (!parsed.success || !(await this.pathPolicy.allowsSpawn(parsed.data.directory))) {
                return { type: 'error', code: 'unavailable' }
            }
            const { runDshHistoricalFork } = await import('@/dsh/utils/dshNativeForkHelper')
            return runDshHistoricalFork(parsed.data)
        })
        this.rpcHandlerManager.registerHandler(RPC_METHODS.DeleteNativeMessages, async (raw: unknown): Promise<DeleteMessagesRpcResponse> => {
            const parsed = DeleteNativeMessagesRpcRequestSchema.safeParse(raw)
            if (!parsed.success) {
                return { ok: false, code: 'failed', error: 'Invalid delete-native-messages request' }
            }
            if (!(await this.pathPolicy.allowsSpawn(parsed.data.directory))) {
                return { ok: false, code: 'unavailable', error: 'Directory is outside this machine\'s workspace roots' }
            }
            if (parsed.data.flavor === 'dsh') {
                const { runDshNativeDelete } = await import('@/dsh/utils/dshNativeDeleteHelper')
                return runDshNativeDelete(parsed.data, { strategy: 'on-disk' })
            }
            const { deleteClaudeMessagesOnDisk } = await import('@/claude/deleteMessages')
            return deleteClaudeMessagesOnDisk({
                workingDirectory: parsed.data.directory,
                sessionId: parsed.data.nativeSessionId,
                request: parsed.data,
                strategy: 'on-disk'
            })
        })
        this.rpcHandlerManager.registerHandler(RPC_METHODS.ForkArchivedCodex, async (raw: unknown) => {
            const request = ForkArchivedCodexRequestSchema.parse(raw)
            const { forkArchivedCodex } = await import('@/codex/shared/archivedFork')
            return forkArchivedCodex(request, () => this.pathPolicy.allowsSpawn(request.directory))
        })
        this.rpcHandlerManager.registerHandler(RPC_METHODS.SpawnHappySession, async (params: any) => {
            const { directory, sessionId, existingSessionId, reservedSessionId, resumeSessionId, machineId, approvedNewDirectoryCreation, agent, model, effort, modelReasoningEffort, yolo, permissionMode, serviceTier, collaborationMode, copilotAgentMode, token, sessionType, worktreeName, startingMode, forkSession, resumeSessionAt, launch: rawLaunch } = params || {}

            if (!directory) {
                throw new Error('Directory is required')
            }

            let launch: SpawnSessionOptions['launch'] = undefined
            if (rawLaunch !== undefined) {
                // The hub's plan carries no key, and none is added here: the session's own process takes it from
                // this point and adds what is on this machine. A plan of the shape a hub of the previous build sends is passed on as it is.
                if (!isLaunchPlan(rawLaunch)) {
                    throw new Error('Invalid session launch plan')
                }
                launch = rawLaunch
            }

            const resolvedDirectory = await this.pathPolicy.resolveForCheck(directory)
            if (!this.pathPolicy.isWithinSpawnRoots(resolvedDirectory)) {
                return {
                    type: 'error',
                    errorMessage: 'Directory is outside this machine\'s workspace roots',
                    code: 'outside_workspace_roots',
                    // Pre-exec: no OS child — hub must delete the prealloc stub (#1911).
                    childStarted: false,
                }
            }

            // A new Claude session reads ~/.claude/settings.json at start, so
            // this is when a drift that happened since the last heartbeat
            // starts to matter. Never blocks the spawn.
            if (agent === 'claude' || agent === 'dsh') {
                this.refreshAgentModelConfigReport()
            }

            const result = await spawnSession({
                directory,
                sessionId,
                existingSessionId,
                reservedSessionId,
                resumeSessionId,
                machineId,
                approvedNewDirectoryCreation,
                agent,
                model,
                effort,
                modelReasoningEffort,
                yolo,
                permissionMode,
                serviceTier,
                collaborationMode,
                copilotAgentMode,
                token,
                sessionType,
                worktreeName,
                startingMode,
                forkSession: forkSession === true,
                resumeSessionAt: typeof resumeSessionAt === 'string' ? resumeSessionAt : undefined,
                launch,
                // For every session, plan or no plan: a session started without one may be switched to a gateway of another machine later.
                hubEntry: this.currentHubEntry(),
                validateDirectory: async (path) => await this.pathPolicy.allowsSpawn(path),
            })

            switch (result.type) {
                case 'success':
                    return { type: 'success', sessionId: result.sessionId }
                case 'requestToApproveDirectoryCreation':
                    return { type: 'requestToApproveDirectoryCreation', directory: result.directory }
                case 'error':
                    return {
                        type: 'error',
                        errorMessage: result.errorMessage,
                        code: result.code,
                        agent: result.agent,
                    }
            }
        })

        this.rpcHandlerManager.registerHandler(RPC_METHODS.StopSession, async (params: any) => {
            const { sessionId, processStartMarker } = params || {}
            if (!sessionId) {
                throw new Error('Session ID is required')
            }

            const status = await stopSession(
                sessionId,
                typeof processStartMarker === 'string' ? { processStartMarker } : undefined
            )
            return { status }
        })

        this.rpcHandlerManager.registerHandler(RPC_METHODS.StopRunner, () => {
            setTimeout(() => requestShutdown(), 100)
            return { message: 'Runner stop request acknowledged' }
        })
    }

    private async emitVersionedUpdateWithTimeout<T>(
        event: 'machine-update-metadata' | 'machine-update-state',
        payload: T,
        signal: AbortSignal,
        deadlineAt: number | null
    ): Promise<unknown> {
        if (!this.socket?.connected) {
            throw new Error('Socket not connected')
        }
        const remainingMs = deadlineAt === null
            ? MACHINE_UPDATE_ACK_TIMEOUT_MS
            : Math.max(1, Math.min(MACHINE_UPDATE_ACK_TIMEOUT_MS, deadlineAt - Date.now()))
        const emitPromise = (event === 'machine-update-metadata'
            ? this.socket.timeout(remainingMs).emitWithAck('machine-update-metadata', payload as Parameters<ClientToServerEvents['machine-update-metadata']>[0])
            : this.socket.timeout(remainingMs).emitWithAck('machine-update-state', payload as Parameters<ClientToServerEvents['machine-update-state']>[0])
        ) as Promise<unknown>

        if (signal.aborted) {
            throw new Error('Aborted')
        }

        return await new Promise<unknown>((resolve, reject) => {
            const onAbort = () => {
                reject(new Error('Aborted'))
            }
            signal.addEventListener('abort', onAbort, { once: true })
            emitPromise.then(
                (value) => {
                    signal.removeEventListener('abort', onAbort)
                    resolve(value)
                },
                (error) => {
                    signal.removeEventListener('abort', onAbort)
                    reject(error)
                }
            )
        })
    }

    private createUpdateAbortScope(options?: { signal?: AbortSignal; timeoutMs?: number }): {
        signal: AbortSignal
        deadlineAt: number | null
        /** The deadline the update was given, in ms from its start: the caller's, or the client's own. */
        timeoutMs: number
        cleanup: () => void
    } {
        const controller = new AbortController()
        const onAbort = () => controller.abort()
        if (this.shutdownAbortController.signal.aborted || options?.signal?.aborted) {
            controller.abort()
        } else {
            this.shutdownAbortController.signal.addEventListener('abort', onAbort, { once: true })
            options?.signal?.addEventListener('abort', onAbort, { once: true })
        }
        // Every update has a deadline: the one given for it, or the client's own.
        const timeoutMs = options?.timeoutMs ?? this.updateDeadlineMs
        let deadlineAt: number | null = null
        let timeoutHandle: ReturnType<typeof setTimeout> | null = null
        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
            deadlineAt = Date.now() + timeoutMs
            timeoutHandle = setTimeout(onAbort, timeoutMs)
            timeoutHandle.unref?.()
        }
        return {
            signal: controller.signal,
            deadlineAt,
            timeoutMs,
            cleanup: () => {
                if (timeoutHandle) {
                    clearTimeout(timeoutHandle)
                    timeoutHandle = null
                }
                this.shutdownAbortController.signal.removeEventListener('abort', onAbort)
                options?.signal?.removeEventListener('abort', onAbort)
            }
        }
    }

    /** Why an update that was not taken is no longer being tried: the runner is stopping, or the hub did not take it in time. */
    private sayWhyAnUpdateEnded(event: 'machine-update-metadata' | 'machine-update-state', timeoutMs: number): string {
        return this.shutdownAbortController.signal.aborted
            ? `[API MACHINE] ${event} is no longer tried: the runner is stopping`
            : `[API MACHINE] ${event} is no longer tried: the hub did not take it within ${timeoutMs} ms`
                + (event === 'machine-update-state' ? ' (it is sent again whenever this runner\'s own socket connects)' : '')
    }

    async updateMachineMetadata(
        handler: (metadata: MachineMetadata | null) => MachineMetadata,
        options?: { signal?: AbortSignal; timeoutMs?: number }
    ): Promise<void> {
        const scope = this.createUpdateAbortScope(options)
        try {
            await withRetry(async () => {
                const updated = handler(this.machine.metadata)

                const answer = await this.emitVersionedUpdateWithTimeout(
                    'machine-update-metadata',
                    {
                        machineId: this.machine.id,
                        metadata: updated,
                        expectedVersion: this.machine.metadataVersion
                    },
                    scope.signal,
                    scope.deadlineAt
                )
                if (scope.signal.aborted) return

                applyVersionedAck(answer, {
                    valueKey: 'metadata',
                    parseValue: (value) => {
                        const parsed = MachineMetadataSchema.safeParse(value)
                        return parsed.success ? parsed.data : null
                    },
                    applyValue: (value) => {
                        this.machine.metadata = value
                    },
                    applyVersion: (version) => {
                        this.machine.metadataVersion = version
                    },
                    logInvalidValue: (context, version) => {
                        const suffix = context === 'success' ? 'ack' : 'version-mismatch ack'
                        logger.debug(`[API MACHINE] Ignoring invalid metadata value from ${suffix}`, { version })
                    },
                    invalidResponseMessage: 'Invalid machine-update-metadata response',
                    errorMessage: 'Machine metadata update failed',
                    versionMismatchMessage: 'Metadata version mismatch'
                })
            }, {
                signal: scope.signal,
                minDelay: 250,
                maxDelay: 1000
            })
        } catch (error) {
            if (scope.signal.aborted) {
                logger.debug(this.sayWhyAnUpdateEnded('machine-update-metadata', scope.timeoutMs))
                return
            }
            throw error
        } finally {
            scope.cleanup()
        }
    }

    async updateRunnerState(
        handler: (state: RunnerState | null) => RunnerState,
        options?: { signal?: AbortSignal; timeoutMs?: number }
    ): Promise<void> {
        const scope = this.createUpdateAbortScope(options)
        try {
            await withRetry(async () => {
                const updated = handler(this.machine.runnerState)

                const answer = await this.emitVersionedUpdateWithTimeout(
                    'machine-update-state',
                    {
                        machineId: this.machine.id,
                        runnerState: updated,
                        expectedVersion: this.machine.runnerStateVersion
                    },
                    scope.signal,
                    scope.deadlineAt
                )
                if (scope.signal.aborted) return

                applyVersionedAck(answer, {
                    valueKey: 'runnerState',
                    parseValue: (value) => {
                        const parsed = RunnerStateSchema.safeParse(value)
                        return parsed.success ? parsed.data : null
                    },
                    applyValue: (value) => {
                        this.machine.runnerState = value
                    },
                    applyVersion: (version) => {
                        this.machine.runnerStateVersion = version
                    },
                    logInvalidValue: (context, version) => {
                        const suffix = context === 'success' ? 'ack' : 'version-mismatch ack'
                        logger.debug(`[API MACHINE] Ignoring invalid runnerState value from ${suffix}`, { version })
                    },
                    invalidResponseMessage: 'Invalid machine-update-state response',
                    errorMessage: 'Machine state update failed',
                    versionMismatchMessage: 'Runner state version mismatch'
                })
            }, {
                signal: scope.signal,
                minDelay: 250,
                maxDelay: 1000
            })
        } catch (error) {
            if (scope.signal.aborted) {
                logger.debug(this.sayWhyAnUpdateEnded('machine-update-state', scope.timeoutMs))
                return
            }
            throw error
        } finally {
            scope.cleanup()
        }
    }

    /**
     * Tell the hub a runner-owned child died without the CLI's normal
     * session-end handshake. Best effort: the hub also has the child socket
     * and its keep-alive expiry as a backstop if this frame is lost.
     */
    reportSessionChildExited(payload: {
        sid: string
        pid: number
        processStartMarker?: string
        time?: number
    }): void {
        if (!this.socket) return
        this.socket.emit('session-child-exited', {
            machineId: this.machine.id,
            sid: payload.sid,
            pid: payload.pid,
            ...(payload.processStartMarker ? { processStartMarker: payload.processStartMarker } : {}),
            time: payload.time ?? Date.now()
        })
    }

    connect(): void {
        this.hubEntryUnsubscribe?.()
        this.hubEntryUnsubscribe = null
        if (this.ownsHubEntryManager && this.hubEntryManager) {
            this.hubEntryManager.dispose()
            this.hubEntryManager = null
            this.ownsHubEntryManager = false
        }

        if (this.injectedHubEntryManager) {
            this.hubEntryManager = this.injectedHubEntryManager
            this.ownsHubEntryManager = false
        } else {
            this.hubEntryManager = new HubEntryManager({
                primaryUrl: configuration.apiUrl,
                fallbackUrlsEnv: process.env.HAPI_API_FALLBACK_URLS,
                failoverAfter: resolveFailoverThreshold(process.env.HAPI_API_FAILOVER_AFTER),
                enablePrimaryProbe: true,
                fetchImpl: this.primaryProbeFetch,
                persistState: this.persistActiveHubEntry,
                stateFilePath: this.persistActiveHubEntry ? activeHubEntryFilePath() : null,
                ...(this.isRelaySuperseded ? { isSuperseded: this.isRelaySuperseded } : {}),
            })
            this.ownsHubEntryManager = true
        }

        this.wakeDetector.start()

        this.hubEntryUnsubscribe = this.hubEntryManager.onChange((nextEntry, reason, previousEntry) => {
            logger.debug(`[API MACHINE] hub entry switched ${previousEntry} -> ${nextEntry} (reason=${reason})`)
            this.rebuildSocket()
        })

        this.createSocket()
        const activeEntry = this.currentHubEntry()
        if (activeEntry !== this.initialRelayEntry) {
            this.initialRelayEntry = activeEntry
            this.relay?.reconnect?.()
        }
    }

    /**
     * Creates — and, after hub entry rotation, re-creates — the machine socket
     * against the currently active entry. Everything origin-independent
     * (auth token, transport options, extra headers) is rebuilt identically
     * for every entry because they all flow through this single path.
     */
    private createSocket(): void {
        this.socket = io(`${this.currentHubEntry()}/cli`, {
            transports: ['websocket'],
            timeout: DEFAULT_SOCKET_CONNECT_TIMEOUT_MS,
            auth: {
                token: this.token,
                clientType: 'machine-scoped' as const,
                machineId: this.machine.id
            },
            path: '/socket.io/',
            ...machineSocketReconnectOptions(),
            ...buildSocketIoExtraHeaderOptions()
        })

        this.socket.on('connect', () => {
            logger.debug('[API MACHINE] Connected to bot')
            // The relay socket follows this one (see `RunnerRelay.hubSocket`).
            this.relay?.hubSocket('connected', this.currentHubEntry())
            // A completed handshake proves the active entry works: reset the
            // failure streak and, while dwelling on a fallback entry, arm the
            // out-of-band Make-Before-Break primary /health probe.
            this.hubEntryManager?.recordConnect()
            this.rpcHandlerManager.onSocketConnect(this.socket)
            this.updateRunnerState((state) => ({
                ...(state ?? {}),
                status: 'running',
                pid: process.pid,
                httpPort: this.machine.runnerState?.httpPort,
                startedAt: Date.now(),
                capabilities: { ...RUNNER_CAPABILITIES }
            })).catch((error) => {
                logger.debug('[API MACHINE] Failed to update runner state on connect', error)
            })

            const hubWorkspaceRoots = this.machine.metadata?.workspaceRoots
            const desiredWorkspaceRoots = this.workspaceRoots
            if (!workspaceRootsEqual(desiredWorkspaceRoots, hubWorkspaceRoots)) {
                if (desiredWorkspaceRoots?.length) {
                    console.log(`[HAPI] Syncing workspace roots to hub: ${formatWorkspaceRoots(desiredWorkspaceRoots)} (current hub value: ${formatWorkspaceRoots(hubWorkspaceRoots)})`)
                } else {
                    console.log(`[HAPI] Clearing workspace roots on hub (was: ${formatWorkspaceRoots(hubWorkspaceRoots)})`)
                }
                this.updateMachineMetadata((current) => {
                    const base = current ?? this.machine.metadata
                    if (!base) {
                        return { workspaceRoots: desiredWorkspaceRoots } as MachineMetadata
                    }
                    if (desiredWorkspaceRoots?.length) {
                        return { ...base, workspaceRoots: desiredWorkspaceRoots }
                    }
                    const { workspaceRoots: _workspaceRoots, ...rest } = base
                    return rest as MachineMetadata
                }).then(() => {
                    console.log(`[HAPI] Workspace roots synced: ${formatWorkspaceRoots(this.machine.metadata?.workspaceRoots)}`)
                }).catch((error) => {
                    console.error('[HAPI] Failed to sync workspace roots:', error instanceof Error ? error.message : error)
                })
            } else if (desiredWorkspaceRoots?.length) {
                console.log(`[HAPI] Workspace roots already up to date on hub: ${formatWorkspaceRoots(desiredWorkspaceRoots)}`)
            }

            this.startKeepAlive()
        })

        this.socket.on('disconnect', (reason) => {
            logger.debug('[API MACHINE] Disconnected from bot', reason)
            // Said before the entry manager is told: a short-lived disconnect may rotate the entry,
            // and the relay socket is told of this one on the entry it was on.
            this.relay?.hubSocket('disconnected', this.currentHubEntry())
            this.rpcHandlerManager.onSocketDisconnect()
            this.stopKeepAlive()
            this.hubEntryManager?.recordDisconnect(reason)
        })

        this.socket.on('rpc-request', async (data: { method: string; params: string; callId?: string }, callback: (response: string) => void) => {
            callback(await this.rpcHandlerManager.handleRequest(data))
        })

        this.socket.on('rpc-cancel', (data: { callId?: string }) => {
            if (typeof data?.callId === 'string') {
                this.rpcHandlerManager.cancelRequest(data.callId)
            }
        })

        this.socket.on('update', (data: Update) => {
            if (data.body.t !== 'update-machine') {
                return
            }

            const update = data.body as UpdateMachineBody
            if (update.machineId !== this.machine.id) {
                return
            }

            if (update.metadata) {
                const parsed = MachineMetadataSchema.safeParse(update.metadata.value)
                if (parsed.success) {
                    this.machine.metadata = parsed.data
                } else {
                    logger.debug('[API MACHINE] Ignoring invalid metadata update', { version: update.metadata.version })
                }
                this.machine.metadataVersion = update.metadata.version
            }

            if (update.runnerState) {
                const next = update.runnerState.value
                if (next == null) {
                    this.machine.runnerState = null
                } else {
                    const parsed = RunnerStateSchema.safeParse(next)
                    if (parsed.success) {
                        this.machine.runnerState = parsed.data
                    } else {
                        logger.debug('[API MACHINE] Ignoring invalid runnerState update', { version: update.runnerState.version })
                    }
                }
                this.machine.runnerStateVersion = update.runnerState.version
            }
        })

        this.socket.on('session-wake', (data) => {
            logger.debug('[API MACHINE] Session wake requested by hub', data)
            this.onSessionWake?.(data.sessionId)
        })

        this.socket.on('connect_error', (error) => {
            logger.debug(`[API MACHINE] Connection error: ${error.message}`)
            // socket.io retries the same origin forever, so cross-border
            // interference on the active entry needs our own rotation: count
            // consecutive failures and switch origins once enough pile up.
            this.hubEntryManager?.recordConnectError(error)
        })

        this.socket.on('error', (payload) => {
            logger.debug('[API MACHINE] Socket error:', payload)
        })
    }

    /**
     * One `machine-alive` heartbeat. It is sent synchronously with the report
     * already in memory, exactly as before the report existed, so heartbeat
     * timing does not depend on a file read.
     */
    private emitKeepAliveNow(): void {
        if (!this.socket) return
        const payload: {
            machineId: string
            time: number
            health?: unknown
            aliveSessions?: string[]
            agentModelConfig?: MachineAgentModelConfigReport
            /** Of this machine's setup files as last computed in the background; the hub reads the machine again when it changes. */
            modelSetup?: { fingerprint: string }
        } = {
            machineId: this.machine.id,
            time: Date.now(),
            health: collectMachineHealth()
        }
        // The runner daemon supervises the agent processes, so its heartbeat is
        // the channel that can vouch for sessions whose own socket is down.
        // Omitted entirely when no provider is wired (non-runner machine clients).
        const aliveSessions = this.getAliveSessionIds?.()
        if (aliveSessions) {
            payload.aliveSessions = aliveSessions
        }
        // Absent until this runner has applied a hub model configuration.
        const modelConfigReport = this.agentModelConfigService.currentReport()
        if (modelConfigReport) {
            payload.agentModelConfig = modelConfigReport
        }
        // Only the runner daemon's heartbeat speaks for the machine (same rule as `aliveSessions`).
        const setupFingerprint = aliveSessions ? currentSetupFingerprint() : undefined
        if (setupFingerprint) {
            payload.modelSetup = { fingerprint: setupFingerprint }
        }
        this.socket.emit('machine-alive', payload)
        const installedCliMtimeMs = getInstalledCliMtimeMs()
        if (
            typeof installedCliMtimeMs === 'number'
            && this.machine.metadata
            && this.machine.metadata.installedCliMtimeMs !== installedCliMtimeMs
        ) {
            void this.updateMachineMetadata((current) => ({
                ...(current ?? this.machine.metadata!),
                installedCliMtimeMs,
            })).catch((error) => {
                logger.debug('[API MACHINE] Failed to refresh installedCliMtimeMs', error)
            })
        }
        this.refreshAgentModelConfigReport()
    }

    /**
     * Looks for drift in the files hapi applied. When the answer differs from
     * what the last heartbeat said, a fresh heartbeat goes out at once instead
     * of waiting for the next tick.
     */
    private refreshAgentModelConfigReport(): void {
        if (this.modelConfigReportRefresh) return
        const sent = this.agentModelConfigService.currentReport()
        const refresh = this.agentModelConfigService.refreshReport()
            .then((fresh) => {
                if (this.socket && JSON.stringify(fresh) !== JSON.stringify(sent)) {
                    this.emitKeepAliveNow()
                }
            })
            .catch((error) => {
                logger.debug('[API MACHINE] Failed to check applied model configuration', error)
            })
            .finally(() => {
                if (this.modelConfigReportRefresh === refresh) {
                    this.modelConfigReportRefresh = null
                }
            })
        this.modelConfigReportRefresh = refresh
    }

    private startKeepAlive(): void {
        this.stopKeepAlive()
        const emitAlive = () => {
            this.emitKeepAliveNow()
        }
        // Prime CPU sampling so the first heartbeat already includes CPU %.
        collectMachineHealth()
        this.keepAliveStartTimeout = setTimeout(() => {
            this.keepAliveStartTimeout = null
            emitAlive()
            this.keepAliveInterval = setInterval(emitAlive, 20_000)
        }, 50)
    }

    private stopKeepAlive(): void {
        if (this.keepAliveStartTimeout) {
            clearTimeout(this.keepAliveStartTimeout)
            this.keepAliveStartTimeout = null
        }
        if (this.keepAliveInterval) {
            clearInterval(this.keepAliveInterval)
            this.keepAliveInterval = null
        }
    }

    /**
     * Tears the current socket down (stopping its own reconnection loop so it
     * cannot fight the rotation) and reconnects through the active entry via
     * the shared construction path in createSocket(). Also clears every timer
     * tied to the abandoned socket so rotations can never leak them.
     */
    private rebuildSocket(): void {
        if (!this.socket) return
        this.stopKeepAlive()
        // The old socket's listeners are dropped on purpose: after rotation
        // they would only observe the abandoned entry's lifecycle.
        this.socket.removeAllListeners()
        this.socket.close()
        this.rpcHandlerManager.onSocketDisconnect()
        this.createSocket()
        this.initialRelayEntry = this.currentHubEntry()
        this.relay?.reconnect?.()
    }

    shutdown(): void {
        this.shutdownAbortController.abort()
        this.wakeDetector.stop()
        void this.relay?.stop().catch(() => undefined)
        this.stopKeepAlive()
        this.hubEntryUnsubscribe?.()
        this.hubEntryUnsubscribe = null
        if (this.ownsHubEntryManager && this.hubEntryManager) {
            this.hubEntryManager.dispose()
            this.hubEntryManager = null
            this.ownsHubEntryManager = false
        } else {
            this.hubEntryManager?.stopPrimaryProbe()
        }
        // The listener holds this client, and the socket is about to close.
        setAgyCatalogChangeListener(null)
        if (this.socket) {
            this.socket.close()
        }
    }
}
