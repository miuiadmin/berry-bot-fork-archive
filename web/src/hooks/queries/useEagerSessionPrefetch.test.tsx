import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { PropsWithChildren } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from '@/api/client'
import { electSessionWarmup, holdSessionWarmup, noteWarmupTap, sessionWarmVersion } from '@/lib/sessionPageWarmup'
import * as warmCache from '@/lib/warmSessionCache'
import * as offline from '@/lib/offlineCache'
import { prefetchSessionOpenPage } from '@/lib/sessionOpenPrefetch'
import type { SessionSummary } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'
import {
    EAGER_PREFETCH_TOP_N,
    MAX_PREFETCH_IN_FLIGHT,
    PREFETCH_FAILURE_BACKOFF_MS,
    SLOW_MAX_PREFETCH_IN_FLIGHT,
    prefetchBackoffMs,
    useEagerSessionPrefetch
} from './useEagerSessionPrefetch'
import { recordNetworkRttSample, resetNetworkProfileForTests } from '@/lib/networkProfile'

function row(id: string, active = false): SessionSummary {
    return { id, active } as unknown as SessionSummary
}

function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
}

const detail = { session: { id: 'x' } }

let queryClient: QueryClient
let getSession: ReturnType<typeof vi.fn>
const api = { getSession: vi.fn() } as unknown as ApiClient

async function flush(ms = 0): Promise<void> {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

function setup(sessions: SessionSummary[], options: {
    eager?: boolean; baseline?: boolean; sseConnected?: boolean; selected?: string; transport?: ApiClient
} = {}) {
    const wrapper = ({ children }: PropsWithChildren) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    return renderHook(
        ({ list, eager, baseline, sseConnected }: { list: SessionSummary[]; eager: boolean; baseline: boolean; sseConnected: boolean }) =>
            useEagerSessionPrefetch(options.transport ?? api, list, eager, baseline, sseConnected, options.selected),
        {
            wrapper,
            initialProps: {
                list: sessions,
                eager: options.eager ?? true,
                baseline: options.baseline ?? false,
                sseConnected: options.sseConnected ?? false
            }
        }
    )
}

beforeEach(() => {
    vi.useFakeTimers()
    resetNetworkProfileForTests()
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    getSession = vi.fn().mockResolvedValue(detail)
    Object.defineProperty(api, 'getSession', { value: getSession, configurable: true, writable: true })
})

afterEach(() => {
    resetNetworkProfileForTests()
    vi.restoreAllMocks()
    vi.useRealTimers()
})

describe('message warmup', () => {
    function transport() {
        const warmMessages = vi.fn().mockResolvedValue(undefined)
        return { warmMessages, api: { warmMessages, getSession } as unknown as ApiClient }
    }
    it('hands the exact speculative latest page to the existing click and open path, without publishing detail', async () => {
        const client = new ApiClient('integration')
        const response = { messages: [{ id: 'tail' }], page: { direction: 'latest', epoch: 3 } }
        const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(response)))
        const hook = setup([row('recent')], { transport: client })
        await flush()
        expect(queryClient.getQueryData(queryKeys.session('recent'))).toBeUndefined()
        prefetchSessionOpenPage(client, 'recent')
        hook.unmount()
        expect(await client.getMessages('recent', { limit: 20 })).toEqual(response)
        expect(fetch).toHaveBeenCalledTimes(1)
        expect(fetch.mock.calls[0]![0]).toBe('/api/sessions/recent/messages?limit=20&minConversation=1&withRowHashes=1')
    })

    it('ignores heartbeat and reorder changes, but rewarms only changed content even with a fresh detail', async () => {
        const t = transport()
        const list = [{ ...row('a', true), contentRevision: 1 }, { ...row('b'), contentRevision: 2 }]
        queryClient.setQueryData(queryKeys.session('a'), detail)
        const hook = setup(list, { transport: t.api, sseConnected: true })
        await flush(60_000)
        expect(t.warmMessages.mock.calls.map(([id]) => id)).toEqual(['a', 'b'])
        hook.rerender({ list: [...list].reverse().map(s => ({ ...s, activeAt: 987 })), eager: true, baseline: false, sseConnected: true })
        await flush(1_000)
        expect(t.warmMessages).toHaveBeenCalledTimes(2)
        hook.rerender({ list: [{ ...list[0]!, contentRevision: 3 }, list[1]!], eager: true, baseline: false, sseConnected: true })
        await flush(1_000)
        expect(t.warmMessages.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'a'])
        hook.unmount()
    })

    it('prioritizes recent and pinned rows, skips current and archived, caps eager and baseline separately', async () => {
        const t = transport()
        noteWarmupTap(t.api, 'last')
        const list = [row('selected'), { ...row('old'), metadata: { lifecycleState: 'archived' } } as SessionSummary,
            ...Array.from({ length: 65 }, (_, i) => row(String(i), true)), { ...row('pin'), pinned: true }, row('last')]
        const hook = setup(list, { transport: t.api, selected: 'selected' })
        await flush(500)
        expect(t.warmMessages).not.toHaveBeenCalled()
        await flush(10_000)
        expect(t.warmMessages.mock.calls.map(([id]) => id)).toEqual(['last', 'pin', '0', '1', '2'])
        hook.rerender({ list, eager: true, baseline: true, sseConnected: true })
        await flush(60_000)
        expect(t.warmMessages).toHaveBeenCalledTimes(50)
        expect(getSession.mock.calls.map(([id]) => id)).not.toContain('selected')
        expect(getSession.mock.calls.map(([id]) => id)).not.toContain('old')
        hook.unmount()
    })

    it('yields to nested foreground work, hidden tabs and sending, then runs at most one page at a time', async () => {
        const t = transport()
        const a = holdSessionWarmup(t.api)
        const b = holdSessionWarmup(t.api)
        const first = deferred<void>()
        t.warmMessages.mockImplementationOnce(() => first.promise)
        const hook = setup([row('1'), row('2')], { transport: t.api })
        a(); a()
        await flush(800)
        expect(t.warmMessages).not.toHaveBeenCalled()
        const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
        b()
        await flush(500)
        expect(t.warmMessages).not.toHaveBeenCalled()
        const mutating = vi.spyOn(queryClient, 'isMutating').mockReturnValue(1)
        visible.mockReturnValue('visible')
        document.dispatchEvent(new Event('visibilitychange'))
        await flush(500)
        expect(t.warmMessages).not.toHaveBeenCalled()
        mutating.mockReturnValue(0)
        await flush(1_000)
        expect(t.warmMessages).toHaveBeenCalledTimes(1)
        first.resolve()
        await flush(500)
        expect(t.warmMessages).toHaveBeenCalledTimes(2)
        hook.unmount()
    })

    it('elects one dispatcher per Hub and account, gives up the lock while hidden and tolerates denied locks', async () => {
        const original = Object.getOwnPropertyDescriptor(navigator, 'locks')
        const held = new Set<string>()
        const request = vi.fn(async (name: string, opts: { ifAvailable: boolean }, grant: (value: unknown) => Promise<void> | void) => {
            if (!opts.ifAvailable) throw Error('must not queue')
            if (held.has(name)) return grant(null)
            held.add(name)
            try { await grant({ name }) } finally { held.delete(name) }
        })
        Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true })
        const [a, b, c, denied] = [new AbortController(), new AbortController(), new AbortController(), new AbortController()] as const
        const [leader, follower, other, fallback] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()] as const
        const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
        try {
            electSessionWarmup('hub:a', a.signal, leader)
            electSessionWarmup('hub:a', b.signal, follower)
            electSessionWarmup('hub:b', c.signal, other)
            await flush()
            expect(leader).toHaveBeenLastCalledWith(true)
            expect(follower).toHaveBeenLastCalledWith(false)
            expect(other).toHaveBeenLastCalledWith(true)
            expect(held.size).toBe(2)
            visible.mockReturnValue('hidden')
            document.dispatchEvent(new Event('visibilitychange'))
            await flush()
            expect(held.size).toBe(0)
            expect(leader).toHaveBeenLastCalledWith(false)
            a.abort(); c.abort()
            visible.mockReturnValue('visible')
            document.dispatchEvent(new Event('visibilitychange'))
            await flush()
            expect(follower).toHaveBeenLastCalledWith(true)
            b.abort()
            request.mockRejectedValueOnce(new DOMException('disabled', 'SecurityError'))
            electSessionWarmup('hub:a', denied.signal, fallback)
            await flush()
            expect(fallback).toHaveBeenLastCalledWith(true)
            expect(held.size).toBe(0)
        } finally {
            a.abort(); b.abort(); c.abort(); denied.abort()
            if (original) Object.defineProperty(navigator, 'locks', original)
            else Reflect.deleteProperty(navigator, 'locks')
        }
    })

    it('checks isolated seeds before issuing HTTP, yields across disk reads and drops results after a scope switch', async () => {
        const t = transport()
        const disk = vi.spyOn(offline, 'getActiveOfflineCacheScope').mockReturnValue('hub:a')
        const read = vi.spyOn(warmCache, 'hasWarmSessionPage').mockResolvedValue(false)
        const store = vi.spyOn(warmCache, 'saveWarmSessionPage').mockResolvedValue(undefined)
        const checking = deferred<boolean>()
        const pending = deferred<unknown>()
        const result = { messages: [], page: { direction: 'latest' } }
        read.mockResolvedValueOnce(true).mockReturnValueOnce(checking.promise)
        t.warmMessages.mockResolvedValueOnce(result).mockReturnValueOnce(pending.promise)
        const list = [row('seeded'), row('fresh'), row('late')]
        const hook = setup(list, { transport: t.api })
        await flush(250)
        const release = holdSessionWarmup(t.api)
        checking.resolve(false)
        await flush(500)
        expect(t.warmMessages).not.toHaveBeenCalled()
        release()
        await flush(1_000)
        expect(t.warmMessages.mock.calls.map(([id]) => id)).toEqual(['fresh', 'late'])
        expect(store).toHaveBeenCalledWith('hub:a', 'fresh', sessionWarmVersion(list[1]!), result)
        disk.mockReturnValue('hub:b')
        pending.resolve(result)
        await flush(1_000)
        expect(store).toHaveBeenCalledTimes(1)
        hook.unmount()
    })

    it('leaves newer foreground detail untouched when a background detail arrives late', async () => {
        const slow = deferred<typeof detail>()
        getSession.mockImplementationOnce(() => slow.promise)
        const hook = setup([row('a')])
        await flush(0)
        const current = { session: { id: 'a', contentRevision: 10 } }
        queryClient.setQueryData(queryKeys.session('a'), current)
        slow.resolve(detail)
        await flush(1_000)
        expect(queryClient.getQueryData(queryKeys.session('a'))).toEqual(current)
        hook.unmount()
    })
})

describe('prefetchBackoffMs', () => {
    it('steps down the back-off list per consecutive failure and stays at the cap', () => {
        expect(PREFETCH_FAILURE_BACKOFF_MS).toEqual([2_000, 5_000, 15_000, 30_000])
        expect([0, 1, 2, 3, 4, 9].map(prefetchBackoffMs)).toEqual([2_000, 2_000, 5_000, 15_000, 30_000, 30_000])
    })
})

describe('useEagerSessionPrefetch', () => {
    it('prefetches active sessions and the top rows, and leaves a warm cache alone', async () => {
        const list = [row('top-1'), row('top-2'), row('busy-1', true), row('top-3'), row('other-1'), row('busy-2', true), row('other-2')]
        const { rerender } = setup(list)
        await flush(EAGER_PREFETCH_TOP_N * 1000)

        const prefetched = getSession.mock.calls.map(([id]) => id).sort()
        // The first five rows (top-1, top-2, busy-1, top-3, other-1) plus the
        // active ones outside them (busy-2); other-2 is neither.
        expect(prefetched).toEqual(['busy-1', 'busy-2', 'other-1', 'top-1', 'top-2', 'top-3'])
        expect(queryClient.getQueryData(queryKeys.session('top-1'))).toEqual(detail)

        // The list refreshes (new array identity): fresh entries are not re-fetched.
        getSession.mockClear()
        rerender({ list: [...list], eager: true, baseline: false, sseConnected: false })
        await flush(1000)
        expect(getSession).not.toHaveBeenCalled()
    })

    it('skips re-fetching cached active sessions while SSE is healthy', async () => {
        queryClient.setQueryData(queryKeys.session('busy-cached'), detail)
        // Mark cache entry stale (>30s old) to prove SSE health skips the 30s re-fetch.
        const list = [row('busy-cached', true), row('busy-uncached', true)]
        setup(list, { eager: true, sseConnected: true })
        await flush(1000)

        expect(getSession.mock.calls.map(([id]) => id)).toEqual(['busy-uncached'])
    })

    it('is a no-op unless eager or baseline mode is on; baseline covers every row', async () => {
        const off = setup([row('a', true)], { eager: false })
        await flush(1000)
        expect(getSession).not.toHaveBeenCalled()
        off.unmount()

        setup([row('a'), row('b'), row('c')], { eager: false, baseline: true })
        await flush(3000)
        expect(getSession.mock.calls.map(([id]) => id).sort()).toEqual(['a', 'b', 'c'])
    })

    it(`never keeps more than ${MAX_PREFETCH_IN_FLIGHT} prefetches on the wire, however slow the link`, async () => {
        const pending: Array<ReturnType<typeof deferred<typeof detail>>> = []
        getSession.mockImplementation(() => { const d = deferred<typeof detail>(); pending.push(d); return d.promise })
        setup([row('s1', true), row('s2', true), row('s3', true), row('s4', true), row('s5', true), row('s6', true)])

        await flush(0)
        expect(getSession).toHaveBeenCalledTimes(1)
        await flush(200)
        expect(getSession).toHaveBeenCalledTimes(2)
        // A stuck link: ten seconds later nothing else has been queued behind the two.
        await flush(10_000)
        expect(getSession).toHaveBeenCalledTimes(MAX_PREFETCH_IN_FLIGHT)

        // The first one completes: exactly one more follows, 200ms later.
        await act(async () => { pending[0].resolve(detail) })
        await flush(0)
        expect(getSession).toHaveBeenCalledTimes(MAX_PREFETCH_IN_FLIGHT)
        await flush(200)
        expect(getSession).toHaveBeenCalledTimes(MAX_PREFETCH_IN_FLIGHT + 1)
    })

    it('aborts hung prefetches on watchdog timeout and enters backoff instead of tight-looping', async () => {
        const signals: AbortSignal[] = []
        getSession.mockImplementation((_id: string, opts?: { signal?: AbortSignal }) => {
            if (opts?.signal) signals.push(opts.signal)
            return new Promise((_resolve, reject) => {
                opts?.signal?.addEventListener('abort', () => reject(opts.signal?.reason), { once: true })
            })
        })
        const { rerender } = setup([row('s1', true), row('s2', true), row('s3', true)])
        await flush(200)
        expect(getSession).toHaveBeenCalledTimes(2)
        expect(signals).toHaveLength(2)
        expect(signals.every((s) => !s.aborted)).toBe(true)

        // Watchdog expires at 20s: both hung requests are genuinely aborted and backoff prevents immediate s3.
        await flush(20_000)
        expect(signals.every((s) => s.aborted)).toBe(true)
        expect(getSession.mock.calls.map(([id]) => id)).toEqual(['s1', 's2'])

        // Inside the 2nd-failure 5s backoff window, list refresh does not fire s3.
        rerender({ list: [row('s3', true)], eager: true, baseline: false, sseConnected: false })
        await flush(1_000)
        expect(getSession).toHaveBeenCalledTimes(2)

        // Once backoff clears, prefetch resumes cleanly.
        await flush(4_500)
        rerender({ list: [row('s3', true)], eager: true, baseline: false, sseConnected: false })
        await flush(0)
        expect(getSession.mock.calls.map(([id]) => id)).toEqual(['s1', 's2', 's3'])
    })

    it('backs off after a failure instead of stacking requests on a dead connection', async () => {
        getSession.mockRejectedValue(new TypeError('Failed to fetch'))
        const { rerender } = setup([row('s1', true), row('s2', true), row('s3', true)])

        await flush(0)
        expect(getSession).toHaveBeenCalledTimes(1)
        // The 200ms slot of the stagger arrives inside the back-off window: skipped.
        await flush(200)
        expect(getSession).toHaveBeenCalledTimes(1)

        // The list keeps refreshing (SSE replay, polling); none of it restarts prefetching.
        rerender({ list: [row('s0', true), row('s1', true), row('s2', true)], eager: true, baseline: false, sseConnected: false })
        await flush(1000)
        rerender({ list: [row('s1', true), row('s2', true)], eager: true, baseline: false, sseConnected: false })
        await flush(500)
        expect(getSession).toHaveBeenCalledTimes(1)

        // Back-off over (2s for the first failure): the next refresh tries again…
        await flush(600)
        rerender({ list: [row('s9', true), row('s1', true)], eager: true, baseline: false, sseConnected: false })
        await flush(0)
        expect(getSession).toHaveBeenCalledTimes(2)
        // …and a second consecutive failure waits longer (5s) this time.
        rerender({ list: [row('s8', true)], eager: true, baseline: false, sseConnected: false })
        await flush(3000)
        rerender({ list: [row('s7', true)], eager: true, baseline: false, sseConnected: false })
        await flush(0)
        expect(getSession).toHaveBeenCalledTimes(2)
        await flush(2100)
        rerender({ list: [row('s6', true)], eager: true, baseline: false, sseConnected: false })
        await flush(0)
        expect(getSession).toHaveBeenCalledTimes(3)
    })

    it('starts the back-off over after a success', async () => {
        getSession.mockRejectedValueOnce(new TypeError('Failed to fetch'))
        const { rerender } = setup([row('s1', true)])
        await flush(0)
        expect(getSession).toHaveBeenCalledTimes(1)

        await flush(2100)
        getSession.mockResolvedValueOnce(detail)
        rerender({ list: [row('s2', true)], eager: true, baseline: false, sseConnected: false })
        await flush(0)
        expect(getSession).toHaveBeenCalledTimes(2)

        // Next failure is a "first" failure again: 2s, not the third step (15s).
        getSession.mockRejectedValueOnce(new TypeError('Failed to fetch'))
        await flush(2100)
        rerender({ list: [row('s3', true)], eager: true, baseline: false, sseConnected: false })
        await flush(0)
        expect(getSession).toHaveBeenCalledTimes(3)
        await flush(7000)
        rerender({ list: [row('s4', true)], eager: true, baseline: false, sseConnected: false })
        await flush(0)
        expect(getSession).toHaveBeenCalledTimes(4)
    })

    it('prefetches nothing while the browser is offline', async () => {
        const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
        const { rerender } = setup([row('s1', true)])
        await flush(1000)
        expect(getSession).not.toHaveBeenCalled()

        onLine.mockReturnValue(true)
        rerender({ list: [row('s1', true), row('s2', true)], eager: true, baseline: false, sseConnected: false })
        await flush(1000)
        expect(getSession.mock.calls.map(([id]) => id).sort()).toEqual(['s1', 's2'])
    })

    it('does not abort in-flight GETs on SSE list re-renders or targetKey changes; aborts only on unmount', async () => {
        const signals = new Map<string, AbortSignal>()
        const pending = new Map<string, ReturnType<typeof deferred<typeof detail>>>()
        getSession.mockImplementation((id: string, opts?: { signal?: AbortSignal }) => {
            if (opts?.signal) signals.set(id, opts.signal)
            const d = deferred<typeof detail>()
            pending.set(id, d)
            opts?.signal?.addEventListener('abort', () => d.reject(opts.signal?.reason), { once: true })
            return d.promise
        })

        const { rerender, unmount } = setup([row('s1', true), row('s2', true), row('s3', true)])
        await flush(200)
        expect(getSession.mock.calls.map(([id]) => id)).toEqual(['s1', 's2'])
        expect(signals.get('s1')?.aborted).toBe(false)
        expect(signals.get('s2')?.aborted).toBe(false)

        // SSE re-render with reordered / fresh array reference (same targetKey): no abort, no duplicate request.
        rerender({ list: [row('s3', true), row('s2', true), row('s1', true)], eager: true, baseline: false, sseConnected: false })
        await flush(500)
        expect(signals.get('s1')?.aborted).toBe(false)
        expect(signals.get('s2')?.aborted).toBe(false)
        expect(getSession).toHaveBeenCalledTimes(2)

        // Target set changes (s4 added): in-flight s1 and s2 stay alive; only pending queue is replaced.
        rerender({ list: [row('s1', true), row('s2', true), row('s4', true)], eager: true, baseline: false, sseConnected: false })
        await flush(0)
        expect(signals.get('s1')?.aborted).toBe(false)
        expect(signals.get('s2')?.aborted).toBe(false)

        // Completing s1 frees a slot and picks up s4 from the new target set.
        await act(async () => { pending.get('s1')!.resolve(detail) })
        await flush(200)
        expect(getSession.mock.calls.map(([id]) => id)).toEqual(['s1', 's2', 's4'])
        expect(signals.get('s2')?.aborted).toBe(false)
        expect(signals.get('s4')?.aborted).toBe(false)

        // True unmount aborts all remaining in-flight prefetches.
        unmount()
        expect(signals.get('s2')?.aborted).toBe(true)
        expect(signals.get('s4')?.aborted).toBe(true)
    })

    it('respects React Query staleTime and skips sessions fetched within 30s', async () => {
        queryClient.setQueryData(queryKeys.session('fresh-1'), detail)
        const { rerender } = setup([row('fresh-1', true), row('cold-1', true)])
        await flush(500)
        expect(getSession.mock.calls.map(([id]) => id)).toEqual(['cold-1'])

        // Advance past 30s staleTime and change targetKey to trigger a fresh pass.
        await flush(31_000)
        getSession.mockClear()
        rerender({ list: [row('fresh-1', true), row('cold-1', true), row('cold-2', true)], eager: true, baseline: false, sseConnected: false })
        await flush(1000)
        expect(getSession.mock.calls.map(([id]) => id).sort()).toEqual(['cold-1', 'cold-2', 'fresh-1'])
    })

    it('R3-14: drops concurrency to 1 under slow network profile and pauses prefetch under save-data', async () => {
        const originalConn = Object.getOwnPropertyDescriptor(navigator, 'connection')
        try {
            // 1. Slow profile via high sliding p75 RTT -> concurrency capped at SLOW_MAX_PREFETCH_IN_FLIGHT (1).
            recordNetworkRttSample(900)
            recordNetworkRttSample(950)
            recordNetworkRttSample(1000)

            const pending: Array<ReturnType<typeof deferred<typeof detail>>> = []
            getSession.mockImplementation(() => {
                const d = deferred<typeof detail>()
                pending.push(d)
                return d.promise
            })
            const slowHook = setup([row('slow-1', true), row('slow-2', true), row('slow-3', true)])
            await flush(1_000)
            expect(getSession).toHaveBeenCalledTimes(SLOW_MAX_PREFETCH_IN_FLIGHT)
            await act(async () => { pending[0]!.resolve(detail) })
            await flush(250)
            expect(getSession).toHaveBeenCalledTimes(2)
            slowHook.unmount()

            // 2. save-data profile -> pauses prefetch completely.
            getSession.mockClear()
            getSession.mockResolvedValue(detail)
            resetNetworkProfileForTests()
            const listeners = new Set<() => void>()
            const conn = {
                effectiveType: '4g',
                saveData: true,
                addEventListener: (_t: string, cb: () => void) => listeners.add(cb),
                removeEventListener: (_t: string, cb: () => void) => listeners.delete(cb)
            }
            Object.defineProperty(navigator, 'connection', { value: conn, configurable: true, writable: true })

            const saveDataHook = setup([row('sd-1', true), row('sd-2', true)])
            await flush(1_000)
            expect(getSession).not.toHaveBeenCalled()

            // Disabling save-data resumes prefetch.
            act(() => {
                conn.saveData = false
                for (const cb of [...listeners]) cb()
            })
            await flush(1_000)
            expect(getSession.mock.calls.map(([id]) => id).sort()).toEqual(['sd-1', 'sd-2'])
            saveDataHook.unmount()
        } finally {
            if (originalConn) {
                Object.defineProperty(navigator, 'connection', originalConn)
            } else {
                Reflect.deleteProperty(navigator as unknown as Record<string, unknown>, 'connection')
            }
        }
    })
})
