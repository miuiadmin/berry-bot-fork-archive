import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { parse as parseYaml } from 'yaml'
import { RPC_METHODS } from '@hapi/protocol'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { configuration } from '@/configuration'
import { HAPI_HUB_ENTRY_ENV, HAPI_MODEL_LAUNCH_ENV, HAPI_MODEL_LAUNCH_VIA_STDIN_ENV, fixedRouteRecordPath } from '@/agentModelConfig/sessionLaunch'
import { SessionModelProxy, type SessionModelProxyOptions } from '@/agentModelConfig/sessionProxy'
import { HAPI_HUB_ENTRIES_ENV, resolveLaunchForThisWrapper } from '@/agentModelConfig/launchResolution'

const harness = vi.hoisted(() => {
    const session = {
        rpcHandlerManager: { registerHandler: vi.fn() },
        keepAlive: vi.fn(),
        emitMessagesConsumed: vi.fn(),
        updateMetadata: vi.fn(),
        onUserMessage: vi.fn(),
        onCancelQueuedMessage: vi.fn(),
        onRetryQueuedMessage: vi.fn(),
        onBeforeReuseLocalId: vi.fn()
    }
    const lifecycleOptions: { stopKeepAlive?: () => void; onBeforeClose?: () => void | Promise<void> } = {}
    const lifecycle = {
        registerProcessHandlers: vi.fn(),
        cleanupAndExit: vi.fn(async () => {
            lifecycleOptions.stopKeepAlive?.()
        }),
        markCrash: vi.fn(),
        setSessionEndReason: vi.fn(),
        setArchiveReason: vi.fn()
    }

    return {
        session,
        lifecycle,
        lifecycleOptions,
        bootstrapExistingSession: vi.fn(),
        bootstrapSession: vi.fn(),
        setControlledByUser: vi.fn(),
        createRunnerLifecycle: vi.fn((options: typeof lifecycleOptions) => {
            lifecycleOptions.stopKeepAlive = options.stopKeepAlive
            lifecycleOptions.onBeforeClose = options.onBeforeClose
            return lifecycle
        }),
        registerKillSessionHandler: vi.fn(),
        registerSessionConfigRpc: vi.fn(),
        launcherLaunch: vi.fn(async () => {}),
        launcherConstructor: vi.fn(),
        launcherUpdateCatalogLaunch: vi.fn(),
        warns: [] as unknown[][],
        /** What each start handed the bootstrap: the first metadata a session is reported with is built from it. */
        bootstrapOptions: [] as Array<Record<string, unknown>>,
    }
})

// The wrapper tells the runner on its standard error once it has read its plan; in these tests nobody listens.
vi.mock('@/agentModelConfig/sessionLaunch', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/agentModelConfig/sessionLaunch')>()
    return {
        ...actual,
        readSessionLaunch: (source: Parameters<typeof actual.readSessionLaunch>[0] = {}) => actual.readSessionLaunch({ ...source, planRead: () => undefined }),
    }
})

vi.mock('@/agent/sessionFactory', () => ({
    bootstrapExistingSession: (...args: unknown[]) => {
        harness.bootstrapOptions.push(args[0] as Record<string, unknown>)
        return harness.bootstrapExistingSession(...args)
    },
    bootstrapSession: (...args: unknown[]) => {
        harness.bootstrapOptions.push(args[0] as Record<string, unknown>)
        return harness.bootstrapSession(...args)
    }
}))
vi.mock('@/agent/runnerLifecycle', () => ({
    createRunnerLifecycle: harness.createRunnerLifecycle,
    setControlledByUser: harness.setControlledByUser
}))
vi.mock('@/claude/registerKillSessionHandler', () => ({
    registerKillSessionHandler: harness.registerKillSessionHandler
}))
vi.mock('@/agent/sessionConfigRpc', () => ({
    registerSessionConfigRpc: harness.registerSessionConfigRpc
}))
vi.mock('@/ui/logger', () => ({
    logger: {
        getLogPath: vi.fn(() => '/tmp/dsh-test/hapi.log'),
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn((...args: unknown[]) => {
            harness.warns.push(args)
        })
    }
}))
vi.mock('./dshRemoteLauncher', () => ({
    DshRemoteLauncher: class {
        constructor(...args: unknown[]) {
            harness.launcherConstructor(...args)
        }

        async launch(): Promise<void> {
            await harness.launcherLaunch()
        }

        async kill(): Promise<void> {}

        updateCatalogLaunch(update: { overlayPath: string; revision: number }): void {
            harness.launcherUpdateCatalogLaunch(update)
        }
    }
}))

import { runDsh } from './runDsh'

describe('runDsh', () => {
    const originalStdin = Object.getOwnPropertyDescriptor(process, 'stdin')
    /** What the runner starts a wrapper with: the mark in the environment, and the plan on its standard input, then the end of it. */
    const stubStdin = (chunks: string[]) => {
        process.env[HAPI_MODEL_LAUNCH_VIA_STDIN_ENV] = '1'
        Object.defineProperty(process, 'stdin', { value: Readable.from(chunks), writable: true, configurable: true })
    }

    beforeEach(() => {
        harness.session.rpcHandlerManager.registerHandler.mockClear()
        harness.lifecycleOptions.stopKeepAlive = undefined
        harness.lifecycleOptions.onBeforeClose = undefined
        harness.bootstrapExistingSession.mockReset()
        harness.bootstrapSession.mockReset()
        harness.setControlledByUser.mockClear()
        harness.createRunnerLifecycle.mockClear()
        harness.registerKillSessionHandler.mockClear()
        harness.registerSessionConfigRpc.mockClear()
        harness.launcherLaunch.mockClear()
        harness.launcherConstructor.mockClear()
        harness.launcherUpdateCatalogLaunch.mockClear()
        harness.warns.length = 0
        harness.bootstrapOptions.length = 0
        delete process.env[HAPI_HUB_ENTRY_ENV]
        delete process.env.HAPI_DSH_KEY_bbbbbbbb
        delete process.env.HAPI_DSH_KEY_cccccccc
        delete process.env.HAPI_DSH_KEY_FIXED
        delete process.env[HAPI_HUB_ENTRIES_ENV]
        harness.bootstrapExistingSession.mockResolvedValue({
            api: {},
            session: harness.session,
            sessionInfo: {
                id: 'hapi-session-dsh',
                metadata: { dshSessionId: 'dsh-session-1' }
            }
        })
    })

    type LauncherOpts = {
        onEffortRollback?: (effort: string | null | undefined) => void
        onEffortDiscovered?: (effort: string) => void
        onModelRollback?: (model: string | null) => void
        onConfigDiscovered?: (model: string | null) => void
    }
    type ConfigRpcOpts = {
        onApply: (config: Record<string, unknown>) => Promise<void>
        onAfterApply?: () => void
    }

    /** A fresh (not resumed) DSH session; returns what the launcher was built with. */
    async function launchFresh(opts: { modelReasoningEffort?: string; model?: string } = {}): Promise<LauncherOpts> {
        harness.bootstrapSession.mockResolvedValue({
            api: {},
            session: harness.session,
            sessionInfo: { id: 'hapi-session-dsh', metadata: {} },
            metadata: {}
        })
        await runDsh({ startedBy: 'runner', workingDirectory: '/tmp/project', ...opts })
        return harness.launcherConstructor.mock.calls.at(-1)![1] as LauncherOpts
    }

    function lastKeepAliveRuntime(): Record<string, unknown> {
        return harness.session.keepAlive.mock.calls.at(-1)![2] as Record<string, unknown>
    }

    /** Drive one user turn through the registered callback and return the queued mode. */
    function queuedMode(): Record<string, unknown> {
        const push = vi.spyOn(MessageQueue2.prototype, 'push')
        try {
            // The session mock is shared across tests: the LAST registration is this run's.
            const onUserMessage = harness.session.onUserMessage.mock.calls.at(-1)![0] as (message: unknown, localId: string) => void
            onUserMessage({ content: { text: 'hello', attachments: [] } }, 'local-1')
            return push.mock.calls[0]![1] as Record<string, unknown>
        } finally {
            push.mockRestore()
        }
    }

    describe('the model the backend reports when the first turn starts it', () => {
        const PICKED = '["hapi-bbbbbbbb","sonnet-x"]'
        const LATER_PICK = '["hapi-cccccccc","claude-x"]'
        const OWN_DEFAULT = '["deepseek-official","deepseek-v4-flash"]'

        /** What the registered config RPC does with a `set-session-config` from the hub. */
        async function hubSets(config: Record<string, unknown>): Promise<void> {
            const rpcOpts = harness.registerSessionConfigRpc.mock.calls.at(-1)![0] as ConfigRpcOpts
            await rpcOpts.onApply(config)
            await rpcOpts.onAfterApply?.()
        }

        it('a model picked before the backend came up stays picked: the first turn runs on it (it was queued with it), and so does the next one, and the keepalive says so', async () => {
            // The commonest way a session begins: create it, pick a model from the menu, send the first turn.
            // dsh starts on that first turn — until then there is no backend to switch.
            const launcherOpts = await launchFresh()
            await hubSets({ model: PICKED })
            expect(lastKeepAliveRuntime().model).toBe(PICKED)
            // The first turn starts the backend; dsh came up on its own default and the launcher reports it.
            launcherOpts.onConfigDiscovered?.(OWN_DEFAULT)
            expect(queuedMode().model).toBe(PICKED)
            expect(lastKeepAliveRuntime().model).toBe(PICKED)
            // The turn after, with nothing in between: still the picked model.
            expect(queuedMode().model).toBe(PICKED)
            expect(lastKeepAliveRuntime().model).toBe(PICKED)
        })

        it('nor does the spawn-time model replace a later pick when the backend comes up on it', async () => {
            // Started on one catalog model, switched to another before the first turn: the backend comes up
            // on the spawn-time one (the launcher applied it) and reports it — the later pick is the session's.
            const launcherOpts = await launchFresh({ model: PICKED })
            await hubSets({ model: LATER_PICK })
            launcherOpts.onConfigDiscovered?.(PICKED)
            expect(queuedMode().model).toBe(LATER_PICK)
            expect(lastKeepAliveRuntime().model).toBe(LATER_PICK)
        })

        it('an explicit "Default" picked before the backend came up stays what the next turn asks for', async () => {
            const launcherOpts = await launchFresh({ model: PICKED })
            await hubSets({ model: null })
            launcherOpts.onConfigDiscovered?.(PICKED)
            expect(queuedMode().model).toBeNull()
        })

        it('with nobody having picked after the spawn, the model the backend came up on is the session\'s, as before', async () => {
            const fromDefault = await launchFresh()
            fromDefault.onConfigDiscovered?.(OWN_DEFAULT)
            expect(queuedMode().model).toBe(OWN_DEFAULT)
            expect(lastKeepAliveRuntime().model).toBe(OWN_DEFAULT)

            const fromSpawnModel = await launchFresh({ model: PICKED })
            fromSpawnModel.onConfigDiscovered?.(PICKED)
            expect(queuedMode().model).toBe(PICKED)
        })

        it('a switch that failed mid-session is still reported as what the session runs on', async () => {
            const launcherOpts = await launchFresh()
            await hubSets({ model: PICKED })
            launcherOpts.onModelRollback?.(OWN_DEFAULT)
            expect(queuedMode().model).toBe(OWN_DEFAULT)
            expect(lastKeepAliveRuntime().model).toBe(OWN_DEFAULT)
        })
    })

    it('seeds a spawn-time reasoning effort into the hub row and every queued turn', async () => {
        const launcherOpts = await launchFresh({ modelReasoningEffort: 'max' })

        expect(harness.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ flavor: 'dsh', modelReasoningEffort: 'max' }))
        launcherOpts.onConfigDiscovered?.('["deepseek-official","glm-5.4"]')
        expect(lastKeepAliveRuntime().modelReasoningEffort).toBe('max')
        expect(queuedMode().modelReasoningEffort).toBe('max')
    })

    it('shows the level the agent really runs with when nothing was requested', async () => {
        const launcherOpts = await launchFresh()

        launcherOpts.onEffortDiscovered?.('high')
        expect(lastKeepAliveRuntime().modelReasoningEffort).toBe('high')
        expect(queuedMode().modelReasoningEffort).toBe('high')
    })

    it('clears a dropped effort once, then carries no effort opinion on later turns', async () => {
        const launcherOpts = await launchFresh()

        launcherOpts.onEffortRollback?.('max')
        launcherOpts.onEffortRollback?.(undefined)
        // This one keepalive overwrites the hub value (null), so the picker
        // drops the failed pick…
        expect(lastKeepAliveRuntime().modelReasoningEffort).toBeNull()
        // …and later turns carry NO effort field: normalizing the dropped
        // preference to null would re-request "Default" (which dsh rejects)
        // and fail on every single turn.
        expect(queuedMode()).not.toHaveProperty('modelReasoningEffort')
    })

    it('registers the local handoff RPC for an active DSH resume', async () => {
        await runDsh({
            existingSessionId: 'hapi-session-dsh',
            resumeSessionId: 'dsh-session-1',
            startedBy: 'terminal',
            startingMode: 'remote',
            workingDirectory: '/tmp/project'
        })

        expect(harness.session.rpcHandlerManager.registerHandler).toHaveBeenCalledWith(
            RPC_METHODS.HandoffLocal,
            expect.any(Function)
        )
    })

    afterEach(() => {
        Object.defineProperty(process, 'stdin', originalStdin!)
        delete process.env[HAPI_MODEL_LAUNCH_VIA_STDIN_ENV]
        delete process.env[HAPI_HUB_ENTRY_ENV]
        delete process.env.HAPI_DSH_KEY_bbbbbbbb
        delete process.env.HAPI_DSH_KEY_cccccccc
    })

    it('reads the plan from its standard input at startup, starts the per-session proxy, writes a per-session 0600 route table without keys, and handles launch updates in set-session-config', async () => {
        stubStdin([JSON.stringify({
            catalogRevision: 1,
            dsh: {
                routes: [{
                    route: 'hapi-bbbbbbbb',
                    displayName: 'Gateway B',
                    baseUrl: 'https://gw-b.example.com',
                    apiKeyEnv: 'HAPI_DSH_KEY_bbbbbbbb',
                    apiKey: 'sk-dsh-b-secret',
                    models: [{ id: 'm1' }],
                }],
            },
        })])

        let resolveLaunch!: () => void
        harness.launcherLaunch.mockImplementationOnce(() => new Promise<void>((resolve) => {
            resolveLaunch = resolve
        }))

        harness.bootstrapSession.mockResolvedValue({
            api: {},
            session: harness.session,
            sessionInfo: { id: 'hapi-session-dsh', metadata: {} },
            metadata: {},
        })

        const runPromise = runDsh({ startedBy: 'runner', workingDirectory: '/tmp/project' })
        await vi.waitFor(() => {
            expect(harness.launcherConstructor).toHaveBeenCalled()
        })

        // Nothing of the plan is in the environment any child would inherit.
        expect(HAPI_MODEL_LAUNCH_ENV in process.env).toBe(false)

        const launcherOpts = harness.launcherConstructor.mock.calls.at(-1)![1] as {
            catalogOverlayPath?: string
            catalogRevision?: number
        }
        expect(launcherOpts.catalogRevision).toBe(1)
        expect(launcherOpts.catalogOverlayPath).toBeTruthy()
        expect(existsSync(launcherOpts.catalogOverlayPath!)).toBe(true)
        if (process.platform !== 'win32') {
            expect(statSync(launcherOpts.catalogOverlayPath!).mode & 0o777).toBe(0o600)
        }
        const initialOverlay = readFileSync(launcherOpts.catalogOverlayPath!, 'utf8')
        expect(initialOverlay).toContain('hapi-bbbbbbbb')
        // The route table names this session's loopback proxy, never the gateway's real address or key.
        expect(initialOverlay).toMatch(/baseURL: '?http:\/\/127\.0\.0\.1:\d+\/dsh\/hapi-bbbbbbbb'?/)
        expect(initialOverlay).not.toContain('https://gw-b.example.com')
        expect(initialOverlay).not.toContain('sk-dsh-b-secret')
        // The child's environment carries the proxy's one-off token under the route's key name, never the real key:
        // the real key lives only in the wrapper's memory.
        const routeKey = process.env.HAPI_DSH_KEY_bbbbbbbb
        expect(routeKey).toMatch(/^hapi-proxy-[a-f0-9]{48}$/)
        expect(routeKey).not.toBe('sk-dsh-b-secret')
        expect(JSON.stringify(process.env)).not.toContain('sk-dsh-b-secret')
        // Loopback is kept out of system/corporate proxies.
        expect(process.env.NO_PROXY).toContain('127.0.0.1')
        expect(process.env.no_proxy).toContain('127.0.0.1')

        // Mid-session set-session-config carrying a new launch plan updates overlay, env, and launcher.
        const rpcOpts = harness.registerSessionConfigRpc.mock.calls.at(-1)![0] as {
            onApply: (config: Record<string, unknown>) => Promise<void>
        }
        await rpcOpts.onApply({
            model: '["hapi-cccccccc","m2"]',
            launch: {
                catalogRevision: 2,
                dsh: {
                    routes: [{
                        route: 'hapi-cccccccc',
                        displayName: 'Gateway C',
                        baseUrl: 'https://gw-c.example.com',
                        apiKeyEnv: 'HAPI_DSH_KEY_cccccccc',
                        apiKey: 'sk-dsh-c-secret',
                        models: [{ id: 'm2' }],
                    }],
                },
            },
        })

        // Same one-off token for the new route (one proxy per session); the real key C never leaves the wrapper.
        expect(process.env.HAPI_DSH_KEY_cccccccc).toBe(routeKey)
        expect(JSON.stringify(process.env)).not.toContain('sk-dsh-c-secret')
        expect(harness.launcherUpdateCatalogLaunch).toHaveBeenCalledWith({
            overlayPath: launcherOpts.catalogOverlayPath,
            revision: 2,
            fixedProxy: false,
        })
        const updatedOverlay = readFileSync(launcherOpts.catalogOverlayPath!, 'utf8')
        expect(updatedOverlay).toContain('hapi-cccccccc')
        expect(updatedOverlay).toMatch(/127\.0\.0\.1:\d+\/dsh\/hapi-cccccccc/)
        expect(updatedOverlay).not.toContain('https://gw-c.example.com')
        expect(updatedOverlay).not.toContain('sk-dsh-c-secret')

        // Closing the session runs the lifecycle's before-close hook (the lifecycle itself is mocked here):
        // awaited, it removes the per-session route table and stops the proxy.
        expect(existsSync(launcherOpts.catalogOverlayPath!)).toBe(true)
        await harness.lifecycleOptions.onBeforeClose!()
        expect(existsSync(launcherOpts.catalogOverlayPath!)).toBe(false)

        resolveLaunch()
        await runPromise
        delete process.env.HAPI_DSH_KEY_bbbbbbbb
        delete process.env.HAPI_DSH_KEY_cccccccc
    })

    describe('a session opened again, whose last provider the route table does not have', () => {
        // dsh opens a session on the provider it last ran on, by name (its own record of it): one the table does not
        // define and the session does not open — "no adapter registered for provider …" (2026-12-09 live; 2026-12-10
        // again for two sessions the hub had just opened again on the installed build).
        const DSH_SESSION = 'dsh-session-9cdb8b'
        let dshHome: string
        const lastUsed = (provider: string, model: string) => {
            mkdirSync(join(dshHome, 'storages', 'session_projcache', 'sessions'), { recursive: true })
            writeFileSync(join(dshHome, 'storages', 'session_projcache', 'sessions', `${DSH_SESSION}.json`), JSON.stringify({
                version: 7,
                record: { identity: { formatVersion: 4 }, rows: { modelSelection: { ver: 3, seq: 294, val: { lastUsed: { provider, model }, pending: null } } } },
            }))
        }
        const plan = (routes: Array<Record<string, unknown>>) => JSON.stringify({
            catalogRevision: 1,
            dsh: { routes },
        })
        const routeB = {
            route: 'hapi-bbbbbbbb',
            displayName: 'Gateway B',
            baseUrl: 'https://gw-b.example.com',
            apiKeyEnv: 'HAPI_DSH_KEY_bbbbbbbb',
            apiKey: 'sk-dsh-b-secret',
            models: [{ id: 'm1' }],
        }
        beforeEach(() => {
            dshHome = mkdtempSync(join(tmpdir(), 'hapi-dsh-home-'))
            process.env.DSH_HOME = dshHome
        })
        afterEach(() => {
            delete process.env.DSH_HOME
            rmSync(dshHome, { recursive: true, force: true })
        })
        type Provider = { api?: string; baseURL?: string; apiKeyEnv?: string; models?: Array<{ id: string }> }
        async function openAgain(stdin: string): Promise<Record<string, Provider>> {
            return (await openAgainWithPath(stdin)).providers
        }
        async function openAgainWithPath(stdin: string): Promise<{ providers: Record<string, Provider>; path: string }> {
            stubStdin([stdin])
            harness.launcherLaunch.mockImplementationOnce(() => new Promise<void>(() => undefined))
            harness.bootstrapExistingSession.mockResolvedValue({
                api: {},
                session: harness.session,
                sessionInfo: { id: 'hapi-session-dsh', metadata: { dshSessionId: DSH_SESSION } },
            })
            const startedBefore = harness.launcherConstructor.mock.calls.length
            void runDsh({ startedBy: 'runner', workingDirectory: '/tmp/project', existingSessionId: 'hapi-session-dsh', resumeSessionId: DSH_SESSION })
            await vi.waitFor(() => expect(harness.launcherConstructor.mock.calls.length).toBeGreaterThan(startedBefore))
            const launcherOpts = harness.launcherConstructor.mock.calls.at(-1)![1] as { catalogOverlayPath?: string }
            const path = launcherOpts.catalogOverlayPath!
            return { providers: providersOf(path), path }
        }
        function providersOf(path: string): Record<string, Provider> {
            const rows = parseYaml(readFileSync(path, 'utf8')) as Array<{ id: string; config?: { providers?: Record<string, Provider> } }>
            return rows.find((row) => row.id === 'llm-pi-ai')?.config?.providers ?? {}
        }

        it('is defined on the table under that name, as the first of the catalog\'s routes, for the one model the session last ran', async () => {
            lastUsed('hapi-8a1cdb8b', 'deepseek-v4-flash-aipm')
            const providers = await openAgain(plan([routeB]))
            expect(Object.keys(providers)).toEqual(['hapi-bbbbbbbb', 'hapi-8a1cdb8b'])
            expect(providers['hapi-8a1cdb8b']).toMatchObject({
                api: 'anthropic-messages',
                apiKeyEnv: 'HAPI_DSH_KEY_bbbbbbbb',
                // Through this session's proxy, as the route it is defined as; never the gateway's address.
                models: [{ id: 'deepseek-v4-flash-aipm' }],
            })
            expect(providers['hapi-8a1cdb8b']!.baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/dsh\/hapi-bbbbbbbb$/)
        })

        it('as the route that has that model when one does, with the model as that route defines it', async () => {
            lastUsed('hapi-222e0223', 'm2')
            const providers = await openAgain(plan([routeB, { ...routeB, route: 'hapi-cccccccc', displayName: 'Gateway C', apiKeyEnv: 'HAPI_DSH_KEY_cccccccc', models: [{ id: 'm2', name: 'Model Two', maxTokens: 4096 }] }]))
            expect(providers['hapi-222e0223']).toMatchObject({
                apiKeyEnv: 'HAPI_DSH_KEY_cccccccc',
                models: [{ id: 'm2', name: 'Model Two' }],
            })
            expect(providers['hapi-222e0223']!.baseURL).toMatch(/\/dsh\/hapi-cccccccc$/)
        })

        it('also for the selection dsh has made and not run on yet, which outranks the one it last ran', async () => {
            // dsh opens a session on its pending selection first (`pending ?? lastUsed`): a pick it never ran stays and outranks.
            mkdirSync(join(dshHome, 'storages', 'session_projcache', 'sessions'), { recursive: true })
            writeFileSync(join(dshHome, 'storages', 'session_projcache', 'sessions', `${DSH_SESSION}.json`), JSON.stringify({
                version: 7,
                record: { rows: { modelSelection: { ver: 3, seq: 294, val: { lastUsed: { provider: 'hapi-bbbbbbbb', model: 'm1' }, pending: { provider: 'hapi-8a1cdb8b', model: 'deepseek-v4-flash-aipm' } } } } },
            }))
            const providers = await openAgain(plan([routeB]))
            // The route it last ran is in the table; the one it would open on is defined for it.
            expect(Object.keys(providers).sort()).toEqual(['hapi-8a1cdb8b', 'hapi-bbbbbbbb'])
            expect(providers['hapi-8a1cdb8b']).toMatchObject({ models: [{ id: 'deepseek-v4-flash-aipm' }] })
        })

        it('and it stays in the table when a later plan is written to the same session (a handoff starts the next dsh from it)', async () => {
            lastUsed('hapi-8a1cdb8b', 'deepseek-v4-flash-aipm')
            const opened = await openAgainWithPath(plan([routeB]))
            expect(Object.keys(opened.providers)).toContain('hapi-8a1cdb8b')
            const rpcOpts = harness.registerSessionConfigRpc.mock.calls.at(-1)![0] as { onApply: (config: Record<string, unknown>) => Promise<void> }
            await rpcOpts.onApply({
                model: '["hapi-cccccccc","m2"]',
                launch: { catalogRevision: 2, dsh: { routes: [{ ...routeB, route: 'hapi-cccccccc', displayName: 'Gateway C', apiKeyEnv: 'HAPI_DSH_KEY_cccccccc', models: [{ id: 'm2' }] }] } },
            })
            const rewritten = providersOf(opened.path)
            expect(Object.keys(rewritten).sort()).toEqual(['hapi-8a1cdb8b', 'hapi-cccccccc'])
            // Still defined as the route that has the model the session was opened on… as the first of the table, here.
            expect(rewritten['hapi-8a1cdb8b']).toMatchObject({ apiKeyEnv: 'HAPI_DSH_KEY_cccccccc', models: [{ id: 'deepseek-v4-flash-aipm' }] })
        })

        it('and in a table of its own when the plan carries no route at all (a machine the hub fills)', async () => {
            lastUsed('hapi-8a1cdb8b', 'deepseek-v4-flash-aipm')
            const providers = await openAgain(JSON.stringify({
                catalogRevision: 1,
                dsh: { own: { config: { api: 'openai-completions', baseURL: 'https://own.example.com/v1' }, models: [{ id: 'own-model' }] }, routes: [] },
            }))
            expect(Object.keys(providers)).toEqual(['hapi-8a1cdb8b'])
            // As the machine's own route is, which is the only address the plan has here.
            expect(providers['hapi-8a1cdb8b']).toMatchObject({ baseURL: 'https://own.example.com/v1', models: [{ id: 'deepseek-v4-flash-aipm' }] })
        })

        it('and not when the table has the name already', async () => {
            lastUsed('hapi-bbbbbbbb', 'm1')
            expect(Object.keys(await openAgain(plan([routeB])))).toEqual(['hapi-bbbbbbbb'])
        })

        it('nor when dsh says nothing of what the session last ran on', async () => {
            expect(Object.keys(await openAgain(plan([routeB])))).toEqual(['hapi-bbbbbbbb'])
        })

        it('nor for a session that is new: it has run on nothing yet', async () => {
            lastUsed('hapi-8a1cdb8b', 'deepseek-v4-flash-aipm')
            stubStdin([plan([routeB])])
            harness.bootstrapSession.mockResolvedValue({ api: {}, session: harness.session, sessionInfo: { id: 'hapi-session-dsh', metadata: {} }, metadata: {} })
            await runDsh({ startedBy: 'runner', workingDirectory: '/tmp/project' })
            const launcherOpts = harness.launcherConstructor.mock.calls.at(-1)![1] as { catalogOverlayPath?: string }
            const rows = parseYaml(readFileSync(launcherOpts.catalogOverlayPath!, 'utf8')) as Array<{ id: string; config?: { providers?: Record<string, Provider> } }>
            expect(Object.keys(rows.find((row) => row.id === 'llm-pi-ai')!.config!.providers!)).toEqual(['hapi-bbbbbbbb'])
        })
    })

    it('a wrapper the runner started sweeps what killed wrappers left behind; one started from a terminal leaves them', async () => {
        // The runner state dir is the suite's own temporary home, shared by every test file of the run — and
        // every wrapper another file starts sweeps it. So this test keeps its own: what it leaves there is
        // removed by the wrapper it starts and by nobody else.
        const home = mkdtempSync(join(tmpdir(), 'hapi-dsh-sweep-home-'))
        const originalHome = Object.getOwnPropertyDescriptor(configuration, 'happyHomeDir')
        Object.defineProperty(configuration, 'happyHomeDir', { value: home, writable: true, configurable: true })
        // What a wrapper that was killed leaves: its hook settings file and its dsh route table, named with its pid.
        const gone = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid!
        const hooksDir = join(configuration.happyHomeDir, 'tmp', 'hooks')
        const overlaysDir = join(configuration.happyHomeDir, 'tmp', 'dsh-overlays')
        mkdirSync(hooksDir, { recursive: true })
        mkdirSync(overlaysDir, { recursive: true })
        const hookFile = join(hooksDir, `session-hook-${gone}.json`)
        const overlayFile = join(overlaysDir, `dsh-catalog-${gone}-0a1b2c3d.yml`)
        writeFileSync(hookFile, '{}')
        writeFileSync(overlayFile, 'providers: {}')
        try {
            await runDsh({
                existingSessionId: 'hapi-session-dsh',
                resumeSessionId: 'dsh-session-1',
                startedBy: 'terminal',
                startingMode: 'remote',
                workingDirectory: '/tmp/project'
            })
            // Long enough for a sweep that should not have been asked for to have finished.
            await new Promise((resolve) => setTimeout(resolve, 500))
            expect(existsSync(hookFile)).toBe(true)
            expect(existsSync(overlayFile)).toBe(true)

            await launchFresh()
            await vi.waitFor(() => {
                expect(existsSync(hookFile)).toBe(false)
                expect(existsSync(overlayFile)).toBe(false)
            }, { timeout: 5_000 })
        } finally {
            Object.defineProperty(configuration, 'happyHomeDir', originalHome!)
            rmSync(home, { recursive: true, force: true })
        }
    })

    it('advertises modelCatalogLaunch, modelRelay and modelCatalogRoutes in the session capabilities when the runner started it, keeping the other flags', async () => {
        harness.session.updateMetadata.mockClear()
        stubStdin([JSON.stringify({
            catalogRevision: 1,
            dsh: { own: { config: { baseURL: 'https://home.example.com' }, models: [{ id: 'own-1' }] }, routes: [] },
        })])
        await launchFresh()

        const mutators = harness.session.updateMetadata.mock.calls.map((call) => call[0] as (metadata: Record<string, unknown>) => Record<string, unknown>)
        expect(mutators.length).toBeGreaterThan(0)
        const next = mutators[0]({ capabilities: { terminal: true }, flavor: 'dsh' })
        expect(next).toEqual({
            capabilities: {
                terminal: true,
                modelCatalogLaunch: true,
                modelRelay: true,
                modelCatalogRoutes: true,
                dshDurableDelivery: true,
                conversationHistory: { deleteMessage: true }
            },
            flavor: 'dsh',
        })
    })

    it('the very first metadata it reports a session with already says whether it can take the hub\'s plan — by who started it', async () => {
        // The hub reads the first report at once; a wrapper that had not said it yet was taken for one from before the catalog.
        harness.bootstrapOptions.length = 0
        await launchFresh()
        expect(harness.bootstrapOptions).toHaveLength(1)
        expect(harness.bootstrapOptions[0]!.metadataOverrides).toEqual({
            capabilities: { modelCatalogLaunch: true, modelRelay: true, modelCatalogRoutes: true, conversationHistory: { deleteMessage: true } }
        })
        // Reopened by the runner: the same.
        harness.bootstrapOptions.length = 0
        await runDsh({ existingSessionId: 'hapi-session-dsh', resumeSessionId: 'dsh-session-1', startedBy: 'runner', startingMode: 'remote', workingDirectory: '/tmp/project' })
        expect(harness.bootstrapOptions[0]!.metadataOverrides).toEqual({
            capabilities: { modelCatalogLaunch: true, modelRelay: true, modelCatalogRoutes: true, conversationHistory: { deleteMessage: true } }
        })
        // Started from a terminal (`hapi resume`): it cannot, from the first report.
        harness.bootstrapOptions.length = 0
        await runDsh({ existingSessionId: 'hapi-session-dsh', resumeSessionId: 'dsh-session-1', startedBy: 'terminal', startingMode: 'remote', workingDirectory: '/tmp/project' })
        expect(harness.bootstrapOptions[0]!.metadataOverrides).toEqual({
            capabilities: { modelCatalogLaunch: false, modelRelay: false, modelCatalogRoutes: false, conversationHistory: { deleteMessage: true } }
        })
    })

    it('a wrapper the runner started says it can take the hub\'s plan even when none came at the start; one started from a terminal says it cannot — and what the hub row remembers is replaced', async () => {
        harness.session.updateMetadata.mockClear()
        await launchFresh()

        const mutators = harness.session.updateMetadata.mock.calls.map((call) => call[0] as (metadata: Record<string, unknown>) => Record<string, unknown>)
        expect(mutators.length).toBeGreaterThan(0)
        expect(mutators[0]({ capabilities: { terminal: true, modelCatalogLaunch: false, modelRelay: false }, flavor: 'dsh' })).toEqual({
            capabilities: {
                terminal: true,
                modelCatalogLaunch: true,
                modelRelay: true,
                modelCatalogRoutes: true,
                dshDurableDelivery: true,
                conversationHistory: { deleteMessage: true }
            },
            flavor: 'dsh',
        })

        // A terminal's wrapper (`hapi resume`) has no plan and never will: it runs on the machine's own route.
        harness.session.updateMetadata.mockClear()
        await runDsh({
            existingSessionId: 'hapi-session-dsh',
            resumeSessionId: 'dsh-session-1',
            startedBy: 'terminal',
            startingMode: 'remote',
            workingDirectory: '/tmp/project'
        })
        const terminalMutators = harness.session.updateMetadata.mock.calls.map((call) => call[0] as (metadata: Record<string, unknown>) => Record<string, unknown>)
        expect(terminalMutators.length).toBeGreaterThan(0)
        expect(terminalMutators[0]({ capabilities: { terminal: true, modelCatalogLaunch: true, modelRelay: true }, flavor: 'dsh' })).toEqual({
            capabilities: {
                terminal: true,
                modelCatalogLaunch: false,
                modelRelay: false,
                modelCatalogRoutes: false,
                dshDurableDelivery: true,
                conversationHistory: { deleteMessage: true }
            },
            flavor: 'dsh',
        })
    })

    it('resolves a plan of this build (no key in it): each route goes to the hub\'s entry with the session token, and neither the token nor the entry reaches dsh or the disk', async () => {
        const TOKEN = 'sess-token-0123456789abcdef'
        const startCalls: SessionModelProxyOptions[] = []
        const realStart = SessionModelProxy.start.bind(SessionModelProxy)
        const startSpy = vi.spyOn(SessionModelProxy, 'start').mockImplementation(async (options) => {
            startCalls.push(options ?? {})
            return await realStart(options)
        })
        try {
            stubStdin([JSON.stringify({
                catalogRevision: 1,
                dsh: {
                    routes: [{
                        route: 'hapi-bbbbbbbb',
                        displayName: 'Gateway B',
                        sourceId: 'src_bbbbbbbb',
                        baseUrl: 'https://gw-b.example.com/v1',
                        apiKeyEnv: 'HAPI_DSH_KEY_bbbbbbbb',
                        api: 'openai-responses',
                        models: [{ id: 'm1' }],
                        keyHere: false,
                    }],
                },
                relay: { token: TOKEN, sources: ['src_bbbbbbbb'] },
            })])
            process.env[HAPI_HUB_ENTRY_ENV] = 'https://hub.example.com/'
            process.env[HAPI_HUB_ENTRIES_ENV] = JSON.stringify(['https://hub.example.com/', 'https://hub2.example.com'])

            let resolveLaunch!: () => void
            harness.launcherLaunch.mockImplementationOnce(() => new Promise<void>((resolve) => {
                resolveLaunch = resolve
            }))
            harness.bootstrapSession.mockResolvedValue({
                api: {},
                session: harness.session,
                sessionInfo: { id: 'hapi-session-dsh', metadata: {} },
                metadata: {},
            })
            const runPromise = runDsh({ startedBy: 'runner', workingDirectory: '/tmp/project' })
            await vi.waitFor(() => {
                expect(harness.launcherConstructor).toHaveBeenCalled()
            })

            // The proxy holds what the plan became on this machine: the hub's entry for dsh, the session token as the key, marked framed.
            expect(startCalls).toHaveLength(1)
            // …and the hub's entries as the runner named them, the one this plan is built on first.
            expect(startCalls[0].hubEntries).toEqual(['https://hub.example.com', 'https://hub2.example.com'])
            expect(startCalls[0].dshRoutes).toEqual([{
                route: 'hapi-bbbbbbbb',
                displayName: 'Gateway B',
                baseUrl: 'https://hub.example.com/cli/model-call/dsh/src_bbbbbbbb',
                apiKeyEnv: 'HAPI_DSH_KEY_bbbbbbbb',
                apiKey: TOKEN,
                api: 'openai-responses',
                models: [{ id: 'm1' }],
                framed: true,
            }])
            expect(startCalls[0].claude ?? null).toBeNull()

            // dsh gets the loopback proxy and the proxy's one-off token, never the entry or the session token.
            const launcherOpts = harness.launcherConstructor.mock.calls.at(-1)![1] as { catalogOverlayPath?: string; catalogRevision?: number }
            expect(launcherOpts.catalogRevision).toBe(1)
            const overlay = readFileSync(launcherOpts.catalogOverlayPath!, 'utf8')
            expect(overlay).toMatch(/baseURL: '?http:\/\/127\.0\.0\.1:\d+\/dsh\/hapi-bbbbbbbb'?/)
            expect(overlay).toContain('api: openai-responses')
            expect(overlay).not.toContain('hub.example.com')
            expect(overlay).not.toContain(TOKEN)
            const routeKey = process.env.HAPI_DSH_KEY_bbbbbbbb
            expect(routeKey).toMatch(/^hapi-proxy-[a-f0-9]{48}$/)
            expect(routeKey).not.toBe(TOKEN)
            // The plan and the mark are gone from the environment; the entry (no secret) stays for later plans; the table was read once and is gone.
            expect(HAPI_MODEL_LAUNCH_ENV in process.env).toBe(false)
            expect(HAPI_MODEL_LAUNCH_VIA_STDIN_ENV in process.env).toBe(false)
            expect(process.env[HAPI_HUB_ENTRY_ENV]).toBe('https://hub.example.com/')
            expect(HAPI_HUB_ENTRIES_ENV in process.env).toBe(false)

            resolveLaunch()
            await runPromise
        } finally {
            startSpy.mockRestore()
            delete process.env.HAPI_DSH_KEY_bbbbbbbb
        }
    })

    it('a session started without a plan, the runner on a fallback entry, that is switched later to a gateway of another machine: its calls go on to the next entry when the one they are built on cannot be connected to', async () => {
        const TOKEN = 'sess-token-0123456789abcdef'
        const refusal = createServer()
        await new Promise<void>((resolve) => refusal.listen(0, '127.0.0.1', () => resolve()))
        const dead = `http://127.0.0.1:${(refusal.address() as AddressInfo).port}`
        await new Promise<void>((resolve) => refusal.close(() => resolve()))
        const seen: string[] = []
        const liveServer = createServer((req, res) => {
            req.on('data', () => {})
            req.on('end', () => {
                seen.push(req.url ?? '')
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end('{}')
            })
        })
        await new Promise<void>((resolve) => liveServer.listen(0, '127.0.0.1', () => resolve()))
        const live = `http://127.0.0.1:${(liveServer.address() as AddressInfo).port}`
        // The runner named its entry and the whole table when it started this wrapper — with no plan to hand over.
        process.env[HAPI_HUB_ENTRY_ENV] = dead
        process.env[HAPI_HUB_ENTRIES_ENV] = JSON.stringify([dead, live])
        const proxies: SessionModelProxy[] = []
        const startCalls: SessionModelProxyOptions[] = []
        const realStart = SessionModelProxy.start.bind(SessionModelProxy)
        const startSpy = vi.spyOn(SessionModelProxy, 'start').mockImplementation(async (options) => {
            startCalls.push(options ?? {})
            const instance = await realStart(options)
            proxies.push(instance)
            return instance
        })
        try {
            await launchFresh()
            // No plan came at the start: nothing is up yet.
            expect(startCalls).toEqual([])

            // Later: the hub switches the session to a model on another machine's gateway. The config RPC (mocked here) resolves the plan first, as the real one does.
            const rpcOpts = harness.registerSessionConfigRpc.mock.calls.at(-1)![0] as { onApply: (config: Record<string, unknown>) => Promise<void> }
            await rpcOpts.onApply({
                model: '["hapi-bbbbbbbb","m1"]',
                launch: await resolveLaunchForThisWrapper({
                    catalogRevision: 2,
                    dsh: { routes: [{ route: 'hapi-bbbbbbbb', displayName: 'Gateway B', sourceId: 'src_bbbbbbbb', baseUrl: 'https://gw-b.example.com/v1', apiKeyEnv: 'HAPI_DSH_KEY_bbbbbbbb', models: [{ id: 'm1' }], keyHere: false }] },
                    relay: { token: TOKEN, sources: ['src_bbbbbbbb'] },
                }),
            })
            expect(startCalls).toHaveLength(1)
            // Built on the entry the runner was on (it refuses just now), with the whole table to fall back on.
            expect(startCalls[0].dshRoutes![0]!.baseUrl).toBe(`${dead}/cli/model-call/dsh/src_bbbbbbbb`)
            expect(startCalls[0].hubEntries).toEqual([dead, live])
            const proxy = proxies[0]!
            const response = await fetch(`${proxy.dshRouteBaseUrl('hapi-bbbbbbbb')}/v1/messages`, {
                method: 'POST',
                headers: { 'x-api-key': proxy.token, 'content-type': 'application/json' },
                body: '{"model":"m1"}',
            })
            expect(response.status).toBe(200)
            expect(seen).toEqual(['/cli/model-call/dsh/src_bbbbbbbb/v1/messages'])
            expect([...proxy.entriesSetAsideUntil().keys()]).toEqual([dead])
        } finally {
            startSpy.mockRestore()
            for (const proxy of proxies) await proxy.close()
            await new Promise<void>((resolve) => liveServer.close(() => resolve()))
        }
    })

    it('a second plan with another session token for the same gateway, sent by set-session-config: what the proxy sends on carries the new token, and the old one is used no more', async () => {
        const TOKEN = 'sess-token-0123456789abcdef'
        const TOKEN_B = 'sess-token-bbbbbbbbbbbbbbbb'
        // A stand-in for the hub's entry: it remembers the token each call carried.
        const seen: string[] = []
        const entry: Server = createServer((req, res) => {
            req.on('data', () => {})
            req.on('end', () => {
                seen.push((req.headers['x-api-key'] as string | undefined) ?? '')
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end('{}')
            })
        })
        await new Promise<void>((resolve) => entry.listen(0, '127.0.0.1', () => resolve()))
        process.env[HAPI_HUB_ENTRY_ENV] = `http://127.0.0.1:${(entry.address() as AddressInfo).port}`
        const plan = (token: string) => ({
            catalogRevision: 1,
            dsh: {
                routes: [{
                    route: 'hapi-bbbbbbbb',
                    displayName: 'Gateway B',
                    sourceId: 'src_bbbbbbbb',
                    baseUrl: 'https://gw-b.example.com/v1',
                    apiKeyEnv: 'HAPI_DSH_KEY_bbbbbbbb',
                    models: [{ id: 'm1' }],
                    keyHere: false,
                }],
            },
            relay: { token, sources: ['src_bbbbbbbb'] },
        })
        stubStdin([JSON.stringify(plan(TOKEN))])
        const proxies: SessionModelProxy[] = []
        const realStart = SessionModelProxy.start.bind(SessionModelProxy)
        const startSpy = vi.spyOn(SessionModelProxy, 'start').mockImplementation(async (options) => {
            const instance = await realStart(options)
            proxies.push(instance)
            return instance
        })
        try {
            let resolveLaunch!: () => void
            harness.launcherLaunch.mockImplementationOnce(() => new Promise<void>((resolve) => {
                resolveLaunch = resolve
            }))
            harness.bootstrapSession.mockResolvedValue({
                api: {},
                session: harness.session,
                sessionInfo: { id: 'hapi-session-dsh', metadata: {} },
                metadata: {},
            })
            const runPromise = runDsh({ startedBy: 'runner', workingDirectory: '/tmp/project' })
            await vi.waitFor(() => {
                expect(harness.launcherConstructor).toHaveBeenCalled()
            })
            const proxy = proxies[0]!
            // What dsh sends: a call to the session's proxy on the route, with the proxy's own token.
            const through = () => fetch(`${proxy.dshRouteBaseUrl('hapi-bbbbbbbb')}/v1/messages`, {
                method: 'POST',
                headers: { 'x-api-key': proxy.token, 'content-type': 'application/json' },
                body: '{"model":"m1"}',
            })
            expect((await through()).status).toBe(200)
            expect(seen).toEqual([TOKEN])

            // The hub sends a second plan: same gateway, another session token (a renewed one). The config RPC
            // (mocked here) resolves it for this machine before it reaches onApply, as the real one does.
            const rpcOpts = harness.registerSessionConfigRpc.mock.calls.at(-1)![0] as { onApply: (config: Record<string, unknown>) => Promise<void> }
            await rpcOpts.onApply({ launch: await resolveLaunchForThisWrapper(plan(TOKEN_B)) })

            expect((await through()).status).toBe(200)
            expect((await through()).status).toBe(200)
            expect(seen).toEqual([TOKEN, TOKEN_B, TOKEN_B])
            resolveLaunch()
            await runPromise
        } finally {
            startSpy.mockRestore()
            for (const proxy of proxies) await proxy.close()
            await new Promise<void>((resolve) => entry.close(() => resolve()))
        }
    })

    it('resolves a plan that points this machine\'s fixed route at the session proxy (a machine whose own dsh routes another tool wrote): the route table holds that route and no `llm-pi-ai` row, the machine\'s own route is recorded with the way back, and no token or entry reaches dsh or the disk', async () => {
        const TOKEN = 'sess-token-0123456789abcdef'
        const recordPath = fixedRouteRecordPath()
        try {
            stubStdin([JSON.stringify({
                catalogRevision: 2,
                dsh: {
                    routes: [],
                    fixed: { original: { maxTokens: 128000, models: [{ id: 'deepseek-v4-flash' }] }, models: [{ sourceId: 'src_aaaaaaaa', model: { id: 'glm-5.4', name: 'GLM 5.4' } }] },
                },
                relay: { token: TOKEN, sources: ['src_aaaaaaaa'] },
            })])
            process.env[HAPI_HUB_ENTRY_ENV] = 'https://hub.example.com'

            let resolveLaunch!: () => void
            harness.launcherLaunch.mockImplementationOnce(() => new Promise<void>((resolve) => {
                resolveLaunch = resolve
            }))
            harness.bootstrapSession.mockResolvedValue({
                api: {},
                session: harness.session,
                sessionInfo: { id: 'hapi-session-dsh', metadata: {} },
                metadata: {},
            })
            const runPromise = runDsh({ startedBy: 'runner', workingDirectory: '/tmp/project' })
            await vi.waitFor(() => {
                expect(harness.launcherConstructor).toHaveBeenCalled()
            })
            // Nothing went wrong on the way (a route table that could not be written would be said here, and left out).
            expect(harness.warns).toEqual([])

            // dsh's route table: the fixed route pointed at the proxy — and no `llm-pi-ai` row, so the machine's own routes stay as they are.
            const launcherOpts = harness.launcherConstructor.mock.calls.at(-1)![1] as { catalogOverlayPath?: string; catalogRevision?: number }
            expect(launcherOpts.catalogRevision).toBe(2)
            const overlay = readFileSync(launcherOpts.catalogOverlayPath!, 'utf8')
            const entries = parseYaml(overlay) as Array<{ id: string; config: Record<string, unknown> }>
            expect(entries.map((entry) => entry.id)).toEqual(['llm-deepseek'])
            expect(entries[0]?.config).toEqual({
                maxTokens: 128000,
                baseURL: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/fixed$/),
                apiKeyEnv: 'HAPI_DSH_KEY_FIXED',
                models: [{ id: 'glm-5.4', name: 'GLM 5.4', maxTokens: 131072 }],
            })
            expect(overlay).not.toContain('hub.example.com')
            expect(overlay).not.toContain(TOKEN)
            // The key of the pointed route, as dsh reads it: the proxy's one-off token.
            const routeKey = process.env.HAPI_DSH_KEY_FIXED
            expect(routeKey).toMatch(/^hapi-proxy-[a-f0-9]{48}$/)
            expect(routeKey).not.toBe(TOKEN)

            // Before anything was pointed: the machine's own route and the way back, for the machine's owner only.
            expect(recordPath).toMatch(/agent-model-config\/fixed-route-record\.json$/)
            expect(existsSync(recordPath)).toBe(true)
            expect(statSync(recordPath).mode & 0o777).toBe(0o600)
            const recordText = readFileSync(recordPath, 'utf8')
            const record = JSON.parse(recordText) as { sessionId: string; original: unknown; pointedAt: { models: Array<{ sourceId: string; modelId: string }> }; rollback: string[] }
            expect(record.sessionId).toBe('hapi-session-dsh')
            expect(record.original).toEqual({ maxTokens: 128000, models: [{ id: 'deepseek-v4-flash' }] })
            expect(record.pointedAt.models).toEqual([{ sourceId: 'src_aaaaaaaa', modelId: 'glm-5.4' }])
            expect(record.rollback).toHaveLength(3)
            expect(recordText).not.toContain(TOKEN)
            expect(recordText).not.toContain(routeKey!)
            expect(recordText).not.toContain('hub.example.com')
            // The plan is gone from the environment.
            expect(HAPI_MODEL_LAUNCH_ENV in process.env).toBe(false)

            resolveLaunch()
            await runPromise
        } finally {
            delete process.env.HAPI_DSH_KEY_FIXED
            rmSync(recordPath, { force: true })
        }
    })
})
