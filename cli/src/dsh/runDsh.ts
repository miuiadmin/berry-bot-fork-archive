import { hashObject } from '@/utils/deterministicJson'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler'
import { registerLocalHandoffHandler } from '@/agent/localHandoff'
import { createRunnerLifecycle, setControlledByUser } from '@/agent/runnerLifecycle'
import { registerSessionConfigRpc } from '@/agent/sessionConfigRpc'
import { bootstrapExistingSession, bootstrapSession } from '@/agent/sessionFactory'
import {
    applyCatalogRouteKeysToEnv,
    applyFixedRouteKeyToEnv,
    cleanupCatalogDshOverlay,
    perSessionCatalogDshOverlayPath,
    readSessionLaunch,
    recordFixedRoute,
    writeCatalogDshOverlay,
    type DshProviderAlias,
} from '@/agentModelConfig/sessionLaunch'
import { SessionModelProxy, applyLoopbackNoProxyToEnv } from '@/agentModelConfig/sessionProxy'
import { onTurnAborted } from '@/agentModelConfig/turnAbort'
import { DSH_OWN_ROUTE, type SessionLaunchPlan } from '@hapi/protocol/modelCatalog'
import { hubEntriesFromEnv } from '@/agentModelConfig/launchResolution'
import { sweepStaleSessionFiles } from '@/agentModelConfig/staleSessionFiles'
import { getInvokedCwd } from '@/utils/invokedCwd'
import { logger } from '@/ui/logger'
import type { AgentState, SessionPermissionMode } from '@/api/types'
import type { Flavors, PermissionModeOf } from '@hapi/protocol/types'

import { DshRemoteLauncher } from './dshRemoteLauncher'
import { readDshModelSelection } from './utils/dshSessionState'
import { DshSession } from './session'
import { dshModeForPreference, type DshMode } from './types'
import { dshImageAttachmentsFor, formatDshUserMessage } from './utils/dshPromptContent'

/**
 * dsh opens a session on the provider it last ran on, by name. One the plan's
 * table does not have — a gateway's name from before — is to be defined on
 * it, for the model the session last ran (see `buildCatalogDshOverlayYaml`).
 * Only for a session that is opened again: a new one has run on nothing yet.
 */
async function dshProvidersToDefineForResume(
    dshSessionId: string | undefined,
    dshLaunch: NonNullable<SessionLaunchPlan['dsh']>
): Promise<DshProviderAlias[] | undefined> {
    if (!dshSessionId) return undefined
    const selection = await readDshModelSelection(dshSessionId)
    // dsh opens the session on its pending selection, else the one it last ran: both are wanted, the pending one first.
    const wanted = [selection.pending, selection.lastUsed].filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    if (wanted.length === 0) return undefined
    const defined = new Set<string>([
        // The machine's own fixed route is the `llm` plugin's own provider, under its own name.
        DSH_OWN_ROUTE,
        ...dshLaunch.routes.map((route) => route.route),
        ...(dshLaunch.ownRoutes ?? []).map((route) => route.route),
    ])
    const seeds: DshProviderAlias[] = []
    for (const entry of wanted) {
        if (defined.has(entry.provider) || seeds.some((seed) => seed.provider === entry.provider)) continue
        logger.info(`[model-launch] the session is to be opened on provider "${entry.provider}" (${entry.model}), which the route table does not have; it is defined there, to open the session`)
        seeds.push({ provider: entry.provider, modelId: entry.model })
    }
    return seeds.length > 0 ? seeds : undefined
}

export async function runDsh(opts: {
    startedBy?: 'runner' | 'terminal'
    startingMode?: 'remote'
    existingSessionId?: string
    /** Fresh machine-spawn stub (`--hapi-session-id`); adopt via bootstrapSession. */
    reservedSessionId?: string
    /** Native ACP session id from `--resume`; resumed via session/resume. */
    resumeSessionId?: string
    /** Spawn-time model override (opaque ACP config-option value). */
    model?: string
    /** Spawn-time reasoning-effort preference (off/low/high/max; dsh's
     *  `reasoning_effort` ACP config option, category thought_level). Seeded
     *  as the live preference so the first queued turn applies it through
     *  session/set_config_option; the "Default" reset maps null → '' like
     *  the in-chat picker. */
    modelReasoningEffort?: string
    /** Spawn-time permission mode — pinned into the child env as
     * DSH_PERMISSION_MODE (read-only / danger-full-access); dsh reads it only
     * at spawn and has no runtime mode RPC. */
    permissionMode?: PermissionModeOf<typeof Flavors.dsh>
    workingDirectory?: string
} = {}): Promise<void> {
    const workingDirectory = opts.workingDirectory ?? getInvokedCwd()
    const startedBy = opts.startedBy ?? 'terminal'
    const startingMode = 'remote' as const

    // Read the hub's plan (which carries no key). The runner put it on this process's standard input — never in
    // its environment, which the OS keeps readable for as long as the process lives — ended it, and said so in
    // the environment; started any other way, nothing is read.
    const initialLaunch = await readSessionLaunch()
    if (startedBy === 'runner') {
        // Housekeeping: what wrappers that were killed left under the runner state dir (never throws, never waits).
        void sweepStaleSessionFiles()
    }
    // The hub's entries the runner named for this session (hub addresses, no secret): a call the entry it was
    // built for cannot take goes on to the next one.
    const hubEntries = hubEntriesFromEnv()
    let sessionModelProxy: SessionModelProxy | null = null
    // A cancelled turn stops what the proxy is still fetching for it too (see turnAbort).
    onTurnAborted(() => { sessionModelProxy?.abortInFlight() })
    let sessionOverlayPath: string | null = null
    let catalogOverlayPath: string | undefined
    let initialCatalogRevision: number | undefined

    const applyDshCatalogLaunch = async (dshLaunch: NonNullable<SessionLaunchPlan['dsh']>, alsoKnownAs?: readonly DshProviderAlias[]): Promise<string> => {
        // A machine whose fixed route another setting left in place keeps it: the door is only in use while a plan says so.
        let fixedRouteInUse = false
        if (dshLaunch.fixed) {
            fixedRouteInUse = true
            // Before anything is changed: what the machine's own route is, and the way back.
            const record = await recordFixedRoute({
                sessionId: sessionInfo.id,
                original: dshLaunch.fixed.original,
                models: dshLaunch.fixed.models.map((entry) => ({ sourceId: entry.sourceId, modelId: entry.model.id })),
            })
            logger.info(`[model-launch] fixed route pointed at the session proxy for this session; the machine's own route ${record.changed ? 'recorded at' : 'is already recorded at'} ${record.path}; hapi writes nothing of the machine's own`)
        }
        if (dshLaunch.routes.length > 0 || dshLaunch.fixed) {
            if (!sessionModelProxy) {
                sessionModelProxy = await SessionModelProxy.start({
                    ...(dshLaunch.routes.length > 0 ? { dshRoutes: dshLaunch.routes } : {}),
                    ...(hubEntries ? { hubEntries } : {}),
                })
            } else {
                sessionModelProxy.setDshRoutes(dshLaunch.routes)
            }
            sessionModelProxy.setFixedRoute(dshLaunch.fixed ? new Map(dshLaunch.fixed.models.map((entry) => [entry.model.id, { baseUrl: entry.entry, apiKey: entry.apiKey }])) : null)
            applyLoopbackNoProxyToEnv()
        } else if (sessionModelProxy) {
            sessionModelProxy.setDshRoutes([])
            sessionModelProxy.setFixedRoute(null)
        }
        const routesForChild = sessionModelProxy && dshLaunch.routes.length > 0
            ? sessionModelProxy.dshProxyRoutes(dshLaunch.routes)
            : dshLaunch.routes
        sessionOverlayPath ??= perSessionCatalogDshOverlayPath()
        const written = await writeCatalogDshOverlay(routesForChild, {
            overlayPath: sessionOverlayPath,
            own: dshLaunch.own,
            fixed: fixedRouteInUse ? dshLaunch.fixed : undefined,
            fixedRouteBaseUrl: sessionModelProxy?.fixedRouteBaseUrl,
            ownRoutes: dshLaunch.ownRoutes,
            alsoKnownAs,
        })
        applyCatalogRouteKeysToEnv(routesForChild)
        if (fixedRouteInUse) applyFixedRouteKeyToEnv(sessionModelProxy!.token)
        return written.path
    }

    const initialState: AgentState = {
        controlledByUser: false,
        startingMode
    }

    // Whether this wrapper can take the hub's plan is said by who started it, and said from the first
    // metadata the session is reported with (see the capabilities write below for what it means).
    const canTakeHubPlan = startedBy === 'runner'
    const capabilitiesOfThisWrapper = {
        capabilities: {
            modelCatalogLaunch: canTakeHubPlan,
            modelRelay: canTakeHubPlan,
            modelCatalogRoutes: canTakeHubPlan,
            conversationHistory: { deleteMessage: true }
        }
    }
    const bootstrap = opts.existingSessionId
        ? await bootstrapExistingSession({
            sessionId: opts.existingSessionId,
            flavor: 'dsh',
            startedBy,
            workingDirectory,
            metadataOverrides: capabilitiesOfThisWrapper
        })
        : await bootstrapSession({
            flavor: 'dsh',
            startedBy,
            workingDirectory,
            metadataOverrides: capabilitiesOfThisWrapper,
            agentState: initialState,
            reservedSessionId: opts.reservedSessionId,
            model: opts.model,
            modelReasoningEffort: opts.modelReasoningEffort
        })
    const { api, session, sessionInfo } = bootstrap
    setControlledByUser(session, startingMode)

    // What dsh will open a session that is opened again on, by name, and the table does not have (see `dshProvidersToDefineForResume`):
    // looked up once, and put in every write of the table — a handoff starts the next dsh from the same file.
    let resumeProviderAliases: DshProviderAlias[] | undefined
    // After the session is known: the record of a fixed route about to be pointed names the session.
    if (initialLaunch?.dsh) {
        try {
            resumeProviderAliases = await dshProvidersToDefineForResume(opts.resumeSessionId, initialLaunch.dsh)
            catalogOverlayPath = await applyDshCatalogLaunch(initialLaunch.dsh, resumeProviderAliases)
            initialCatalogRevision = initialLaunch.catalogRevision
        } catch (error) {
            // Without the route table the session still runs on the machine's
            // own route; the hub's catalog models then fail to switch and roll
            // back, which is better than not starting the session at all.
            logger.warn('[dsh] could not write the model catalog routes; starting without them', {
                message: error instanceof Error ? error.message : String(error),
            })
        }
    }

    // This wrapper starts dsh from the hub's launch plan (extra routes and
    // their keys, the machine's own routes carried whole, routes of every
    // protocol), so the hub may attach one to a model change too. It is said
    // by who started the wrapper, not by whether a plan came at the start:
    // the runner does not always have one to give, and such a session must
    // keep the right to be switched later — its wrapper takes the plan the
    // hub pushes then. A wrapper started from a terminal (`hapi resume`) has
    // no plan and never will: the session runs on the machine's own route,
    // and the hub must not switch it to a gateway of another machine. Said
    // either way, so that what a wrapper of before claimed for this session
    // is replaced rather than left standing. It was already said in the first
    // metadata the session was reported with (the bootstrap above); this
    // write says it again so that no other path can be the only one to have
    // said it. No other write here rebuilds `capabilities`.
    session.updateMetadata((metadata) => ({
        ...metadata,
        // `modelCatalogRoutes`: this wrapper writes the machine's own dsh routes back beside the catalog's
        // (`ownRoutes` of a plan), so the hub may mount a route of the catalog on a machine whose own routes
        // another tool wrote. A wrapper of an earlier build would refuse such a plan whole, and says nothing of the kind.
        capabilities: {
            ...metadata.capabilities,
            modelCatalogLaunch: canTakeHubPlan,
            modelRelay: canTakeHubPlan,
            modelCatalogRoutes: canTakeHubPlan,
            dshDurableDelivery: true,
            conversationHistory: {
                ...metadata.capabilities?.conversationHistory,
                deleteMessage: true
            }
        }
    }))

    const queue = new MessageQueue2<DshMode>((mode) => hashObject(mode))
    const sessionRef: { current: DshSession | null } = { current: null }
    const launcherRef: { current: DshRemoteLauncher | null } = { current: null }
    // Three-state preference: undefined = nothing requested yet (ordinary
    // turns carry no model field), null = the picker's explicit "Default"
    // reset, string = a concrete model. Only the config RPC ever sets null.
    let currentModel: string | null | undefined = opts.model
    // Whether a model was picked for this session after the spawn (by the hub,
    // through set-session-config — a concrete model, or the explicit "Default").
    // Until one is, the model the backend reports when it comes up is the
    // session's; once one is, what the backend reports is not adopted over it.
    let modelPickedAfterSpawn = false
    // Reasoning-effort preference (undefined until the picker is used; null =
    // the "Default" reset, mapped to DSH's '' = Provider default). A spawn-time
    // --model-reasoning-effort seeds it so the first queued turn applies it
    // through session/set_config_option.
    let currentReasoningEffort: string | null | undefined = opts.modelReasoningEffort

    const syncSessionMode = () => {
        const active = sessionRef.current
        if (!active) return
        active.setModel(currentModel ?? null)
        // Mirror the reasoning-effort tracking into the keepalive runtime so
        // the hub picker always shows the live preference (in particular the
        // corrected value after a rollback below).
        active.setModelReasoningEffort(currentReasoningEffort)
        active.pushKeepAlive()
    }

    session.onUserMessage((message, localId) => {
        queue.push(
            // Non-image attachments keep the @path text form; inline-capable
            // images ride the mode and become ACP image content blocks at
            // prompt time (utils/dshPromptContent).
            formatDshUserMessage(message.content.text, message.content.attachments),
            {
                ...dshModeForPreference(currentModel),
                ...(currentReasoningEffort !== undefined ? { modelReasoningEffort: currentReasoningEffort } : {}),
                ...dshImageAttachmentsFor(message.content.attachments)
            },
            localId
        )
    })
    session.onCancelQueuedMessage((localId) => queue.cancelByLocalId(localId))
    session.onRetryQueuedMessage((localId) => queue.releaseIndeterminateBatchLocalId(localId))
    session.onBeforeReuseLocalId((localId) => queue.canReuseLocalId(localId))

    registerSessionConfigRpc({
        rpcHandlerManager: session.rpcHandlerManager,
        flavor: 'dsh',
        modelMode: 'nullable',
        modelReasoningEffortMode: 'nullable',
        effortMode: 'ignore',
        onApply: async (config) => {
            if (config.launch?.dsh) {
                const overlayPath = await applyDshCatalogLaunch(config.launch.dsh, resumeProviderAliases)
                launcherRef.current?.updateCatalogLaunch?.({
                    overlayPath,
                    revision: config.launch.catalogRevision,
                    fixedProxy: Boolean(config.launch.dsh.fixed),
                })
            }
            if (config.model !== undefined) {
                currentModel = config.model
                modelPickedAfterSpawn = true
            }
            if (config.modelReasoningEffort !== undefined) currentReasoningEffort = config.modelReasoningEffort
            // Runtime permission-mode switching (mode picker in the web/mobile
            // UI); the applied mode is what the ACP permission bridge consults
            // per request.
            if (config.permissionMode !== undefined) {
                sessionRef.current?.setPermissionMode(config.permissionMode)
            }

        },
        onAfterApply: syncSessionMode
    })

    const lifecycle = createRunnerLifecycle({
        session,
        logTag: 'dsh',
        stopKeepAlive: () => sessionRef.current?.stopKeepAlive(),
        onBeforeClose: async () => {
            launcherRef.current?.kill()
            // Awaited, so the session's route table and proxy are gone by the time the session is closed.
            await sessionModelProxy?.close()
            await cleanupCatalogDshOverlay(sessionOverlayPath)
        }
    })
    lifecycle.registerProcessHandlers()
    registerKillSessionHandler(session.rpcHandlerManager, lifecycle, session)
    // `hapi resume` hands active sessions over via the HandoffLocal RPC before
    // dispatching locally; without this registration an active DSH resume fails
    // with an unregistered-method error instead of archiving the running copy.

    registerLocalHandoffHandler(session.rpcHandlerManager, lifecycle)

    const dshSession = new DshSession({
        api,
        client: session,
        path: workingDirectory,
        logPath: logger.getLogPath(),
        sessionId: opts.resumeSessionId ?? bootstrap.metadata.dshSessionId ?? null,
        model: opts.model,
        messageQueue: queue,
        onModeChange: () => {},
        startedBy,
        permissionMode: opts.permissionMode
    })
    const launcher = new DshRemoteLauncher(dshSession, {
        model: opts.model,
        onReady: () => session.emitSessionReady(),
        // Spawn-time sandbox preset only: read-only pins
        // DSH_PERMISSION_MODE=read-only and yolo danger-full-access on the
        // child env; default/safe-yolo leave it unset (server default
        // workspace-write). Mid-session switches stay HAPI-side auto-approval
        // — dsh exposes no runtime mode RPC.
        permissionMode: opts.permissionMode,
        ...(catalogOverlayPath !== undefined ? { catalogOverlayPath, catalogFixedProxy: Boolean(initialLaunch?.dsh?.fixed) } : {}),
        ...(initialCatalogRevision !== undefined ? { catalogRevision: initialCatalogRevision } : {}),
        onModelRollback: (model) => {
            currentModel = model ?? undefined
            syncSessionMode()
        },
        onEffortRollback: (effort) => {
            // A failed effort switch never took on the dsh side: track what
            // the launcher really runs with (mirror of the model rollback
            // path above). undefined = nothing tracked, and it must STAY
            // undefined: normalizing it to null would put an explicit
            // "Default" on every later turn and re-fail the switch each time.
            // The picker's failed pick is cleared once, right here — this
            // keepalive writes null (which overwrites the hub value) while
            // later keepalives carry no effort opinion at all.
            currentReasoningEffort = effort
            const active = sessionRef.current
            if (!active) return
            active.setModelReasoningEffort(effort ?? null)
            active.pushKeepAlive()
        },
        onEffortDiscovered: (effort) => {
            // The session came up on a level nobody picked (dsh always runs on
            // some level): show it instead of a "Default" dsh does not have.
            currentReasoningEffort = effort
            syncSessionMode()
        },
        onConfigDiscovered: (model) => {
            // The backend starts on the first turn and reports the model it came
            // up on. That is the session's model only while nobody has picked
            // one since the spawn: a model the hub picked before the backend
            // was there is kept — the first turn was queued with it and runs on
            // it, every turn after must too, and the keepalive must say so.
            // (It used to be adopted whatever had been picked: the turn after
            // the first quietly went back to the machine's own default, and the
            // hub row followed.)
            if (modelPickedAfterSpawn) return
            // Discovery reporting no model leaves the preference unset — an
            // ordinary turn must not turn into a "Default" reset request.
            currentModel = model ?? undefined
            syncSessionMode()
        }
    })

    sessionRef.current = dshSession
    launcherRef.current = launcher

    let crashed = false
    try {
        await launcher.launch()
    } catch (error) {
        crashed = true
        lifecycle.markCrash(error)
    } finally {
        if (!crashed) lifecycle.setSessionEndReason('completed')
        await lifecycle.cleanupAndExit()
    }
}
