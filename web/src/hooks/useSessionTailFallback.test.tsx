import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import type { SyncEvent } from '@/types/api'
import {
    SESSION_TAIL_BUSY_TICK_MS,
    SESSION_TAIL_IDLE_MIN_GAP_MS,
    useSessionTailFallback
} from './useSessionTailFallback'
import {
    activateMessageWindow,
    clearMessageWindow,
    getMessageWindowEpoch,
    ingestIncomingMessages,
    recoverWindowAfterGapResume,
    rewindMessageWindow,
    syncTailMessages
} from '@/lib/windowStoreBridge'

vi.mock('@/lib/windowStoreBridge', () => ({
    activateMessageWindow: vi.fn(),
    clearMessageWindow: vi.fn(),
    getMessageWindowEpoch: vi.fn(),
    ingestIncomingMessages: vi.fn(),
    recoverWindowAfterGapResume: vi.fn((): Promise<void> => Promise.resolve()),
    rewindMessageWindow: vi.fn(),
    syncTailMessages: vi.fn((): Promise<void> => Promise.resolve())
}))

const api = {} as Parameters<typeof useSessionTailFallback>[0]['api']

function messageReceived(sessionId: string, messageId: string): SyncEvent {
    return {
        type: 'message-received',
        sessionId,
        message: {
            id: messageId,
            seq: 5,
            createdAt: 123,
            content: { role: 'agent', content: { type: 'text', text: 'hi' } }
        }
    } as unknown as SyncEvent
}

describe('useSessionTailFallback', () => {
    let queryClient: QueryClient

    beforeEach(() => {
        vi.clearAllMocks()
        vi.mocked(getMessageWindowEpoch).mockReturnValue(1)
        queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    })

    afterEach(() => {
        queryClient.clear()
        vi.restoreAllMocks()
        vi.useRealTimers()
    })

    function render(sessionId: string | null, sseConnected = false) {
        return renderHook(
            ({ id, connected }) => useSessionTailFallback({ api, sessionId: id, queryClient, sseConnected: connected }),
            { initialProps: { id: sessionId, connected: sseConnected } }
        )
    }

    it('ingests message-received for the selected session once its window exists', () => {
        const { result } = render('sess-1')
        act(() => {
            result.current(messageReceived('sess-1', 'm-1'))
        })

        expect(ingestIncomingMessages).toHaveBeenCalledWith('sess-1', [
            expect.objectContaining({ id: 'm-1' })
        ])
    })

    it('does not seed a window that was never opened', () => {
        vi.mocked(getMessageWindowEpoch).mockReturnValue(null)
        const { result } = render('sess-1')
        act(() => {
            result.current(messageReceived('sess-1', 'm-1'))
        })

        expect(ingestIncomingMessages).not.toHaveBeenCalled()
    })

    it('ignores events for other sessions', () => {
        const { result } = render('sess-1')
        act(() => {
            result.current(messageReceived('sess-other', 'm-1'))
        })

        expect(ingestIncomingMessages).not.toHaveBeenCalled()
    })

    it('applies rewind invalidations and resyncs the tail', () => {
        const { result } = render('sess-1')
        act(() => {
            result.current({
                type: 'messages-invalidated',
                sessionId: 'sess-1',
                reason: 'rewind',
                truncateFromLocalId: 'local-9'
            } as unknown as SyncEvent)
        })

        expect(rewindMessageWindow).toHaveBeenCalledWith('sess-1', 'local-9')
        expect(syncTailMessages).toHaveBeenCalledWith(api, 'sess-1')
        // The window kept its rows: nothing to reconcile.
        expect(activateMessageWindow).not.toHaveBeenCalled()
    })

    it('clears the window on non-rewind invalidations', () => {
        const { result } = render('sess-1')
        act(() => {
            result.current({ type: 'messages-invalidated', sessionId: 'sess-1' } as unknown as SyncEvent)
        })

        expect(clearMessageWindow).toHaveBeenCalledWith('sess-1')
        expect(syncTailMessages).toHaveBeenCalledWith(api, 'sess-1')
    })

    it("arms the open's reconcile before the resync that rebuilds a cleared window", () => {
        // A rewind from elsewhere (the CLI, another device) clears the window while the stream stays
        // connected: the rebuild's first page is twenty rows, and only the open's own reconcile asks for
        // the page behind them. Without it the window stayed at twenty rows until the user left and returned.
        const { result } = render('sess-1')
        act(() => {
            result.current({ type: 'messages-invalidated', sessionId: 'sess-1', reason: 'rewind' } as unknown as SyncEvent)
        })

        expect(clearMessageWindow).toHaveBeenCalledTimes(1)
        expect(activateMessageWindow).toHaveBeenCalledWith('sess-1', { reconcileAfterFirstPage: true })
        expect(syncTailMessages).toHaveBeenCalledWith(api, 'sess-1')
    })

    describe('fallback ticker', () => {
        beforeEach(() => {
            vi.useFakeTimers()
        })

        function sessionRow(active: boolean, thinking: boolean) {
            return { sessions: [{ id: 'sess-1', active, thinking }] }
        }

        const key = queryKeys.session('sess-1')
        const detail = (thinking: boolean) => ({ session: { id: 'sess-1', active: true, thinking } })
        const tick = async (ms: number) => {
            await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
        }

        it.each([true, false])('checks a busy session every 5s regardless of SSE health (%s)', async connected => {
            queryClient.setQueryData(queryKeys.sessions, sessionRow(true, true))
            render('sess-1', connected)
            await tick(4_999)
            expect(syncTailMessages).not.toHaveBeenCalled()
            await tick(10_001)
            expect(syncTailMessages).toHaveBeenCalledTimes(3)
            expect(syncTailMessages).toHaveBeenCalledWith(api, 'sess-1')
            expect(recoverWindowAfterGapResume).not.toHaveBeenCalled()
        })

        it.each([true, false])('checks an idle session every 15s without latest-page refresh (active=%s)', async active => {
            queryClient.setQueryData(queryKeys.sessions, sessionRow(active, false))
            render('sess-1', true)
            await tick(14_999)
            expect(syncTailMessages).not.toHaveBeenCalled()
            await tick(15_001)
            expect(syncTailMessages).toHaveBeenCalledTimes(2)
            expect(recoverWindowAfterGapResume).not.toHaveBeenCalled()
        })

        it('observes a whole short turn between ticks, ignoring duplicate idle frames and other sessions', async () => {
            queryClient.setQueryData(key, detail(false))
            render('sess-1', true)
            queryClient.setQueryData(key, detail(true))
            queryClient.setQueryData(key, detail(false))
            queryClient.setQueryData(key, detail(false))
            queryClient.setQueryData(queryKeys.session('other'), detail(true))
            await tick(500)
            expect(recoverWindowAfterGapResume).toHaveBeenCalledExactlyOnceWith(api, 'sess-1')
            expect(syncTailMessages).not.toHaveBeenCalled()
            await tick(30_000)
            expect(recoverWindowAfterGapResume).toHaveBeenCalledTimes(1)
        })

        it.each([100, 300])('refetches the observed session independently and respects list clock %i', async activeAt => {
            const row = { id: 'sess-1', active: true, thinking: true, activeAt, contentRevision: 7 }
            queryClient.setQueryData(queryKeys.sessions, { sessions: [row] }, { updatedAt: 123 })
            queryClient.setQueryData(key, detail(true))
            const fresh = { session: { ...detail(false).session, activeAt: 200 } }
            const queryFn = vi.fn(async () => fresh)
            const observer = new QueryObserver(queryClient, { queryKey: key, queryFn, staleTime: Infinity })
            const stop = observer.subscribe(() => {})
            try {
                render('sess-1', true)
                await tick(SESSION_TAIL_BUSY_TICK_MS + 500)
                expect(queryFn).toHaveBeenCalledTimes(1)
                expect(queryClient.getQueryData(key)).toEqual(fresh)
                expect(queryClient.getQueryData(queryKeys.sessions)).toEqual({
                    sessions: [activeAt > 200 ? row : { ...row, activeAt: 200, thinking: false }]
                })
                expect(queryClient.getQueryState(queryKeys.sessions)?.dataUpdatedAt).toBe(123)
                expect(recoverWindowAfterGapResume).toHaveBeenCalledTimes(1)
                await tick(SESSION_TAIL_IDLE_MIN_GAP_MS)
                expect(queryFn).toHaveBeenCalledTimes(2)
                expect(recoverWindowAfterGapResume).toHaveBeenCalledTimes(1)
            } finally {
                stop()
            }
        })

        it('does not overlap slow checks; a finish in flight gets one trailing recovery', async () => {
            let release!: () => void
            vi.mocked(syncTailMessages).mockReturnValueOnce(new Promise(resolve => { release = resolve }))
            queryClient.setQueryData(key, detail(true))
            render('sess-1')
            await tick(20_000)
            queryClient.setQueryData(key, detail(false))
            await tick(500)
            expect(syncTailMessages).toHaveBeenCalledTimes(1)
            expect(recoverWindowAfterGapResume).not.toHaveBeenCalled()
            release()
            await tick(0)
            expect(recoverWindowAfterGapResume).toHaveBeenCalledTimes(1)
        })

        it('pauses hidden checks and merges a hidden finish and multiple wake signals', async () => {
            const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
            queryClient.setQueryData(key, detail(true))
            render('sess-1', true)
            queryClient.setQueryData(key, detail(false))
            await tick(30_000)
            expect(syncTailMessages).not.toHaveBeenCalled()
            expect(recoverWindowAfterGapResume).not.toHaveBeenCalled()
            visible.mockReturnValue('visible')
            document.dispatchEvent(new Event('visibilitychange'))
            window.dispatchEvent(new Event('online'))
            await tick(100)
            window.dispatchEvent(new Event('pageshow'))
            expect(syncTailMessages).not.toHaveBeenCalled()
            expect(recoverWindowAfterGapResume).toHaveBeenCalledTimes(1)
        })

        it('does not check offline, then catches up on network regain', async () => {
            const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
            render('sess-1')
            await tick(30_000)
            expect(syncTailMessages).not.toHaveBeenCalled()
            online.mockReturnValue(true)
            window.dispatchEvent(new Event('online'))
            expect(syncTailMessages).toHaveBeenCalledTimes(1)
        })

        it('drops the old finish and timer on session switch and unmount', async () => {
            queryClient.setQueryData(key, detail(true))
            const hook = render('sess-1')
            queryClient.setQueryData(key, detail(false))
            hook.rerender({ id: 'sess-2', connected: true })
            await tick(SESSION_TAIL_IDLE_MIN_GAP_MS)
            expect(recoverWindowAfterGapResume).not.toHaveBeenCalled()
            expect(syncTailMessages).toHaveBeenCalledExactlyOnceWith(api, 'sess-2')
            hook.unmount()
            window.dispatchEvent(new Event('online'))
            await tick(30_000)
            expect(syncTailMessages).toHaveBeenCalledTimes(1)
        })

        it('restarts the cadence on a bfcache wake, not an initial pageshow', async () => {
            render('sess-1', true)
            window.dispatchEvent(new PageTransitionEvent('pageshow'))
            await tick(2_100)
            expect(syncTailMessages).not.toHaveBeenCalled()
            window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
            expect(syncTailMessages).toHaveBeenCalledExactlyOnceWith(api, 'sess-1', { ensureAfterCurrent: true })
            await tick(14_999)
            expect(syncTailMessages).toHaveBeenCalledTimes(1)
            await tick(1)
            expect(syncTailMessages).toHaveBeenCalledTimes(2)
            queryClient.setQueryData(key, detail(true))
            await tick(5_000)
            expect(syncTailMessages).toHaveBeenCalledTimes(3)
        })

        it('merges wakes during a pending request and drops the trailing wake after navigation', async () => {
            let release!: () => void
            vi.mocked(syncTailMessages).mockReturnValueOnce(new Promise(resolve => { release = resolve }))
            queryClient.setQueryData(key, detail(true))
            const hook = render('sess-1', true)
            await tick(5_000)
            window.dispatchEvent(new Event('online'))
            document.dispatchEvent(new Event('visibilitychange'))
            expect(syncTailMessages).toHaveBeenCalledTimes(1)
            hook.rerender({ id: null, connected: false })
            release()
            await tick(30_000)
            expect(syncTailMessages).toHaveBeenCalledTimes(1)
            expect(recoverWindowAfterGapResume).not.toHaveBeenCalled()
        })

        it('retries a rejected completion on the next tick without an immediate loop', async () => {
            vi.mocked(recoverWindowAfterGapResume).mockRejectedValueOnce(new Error('offline'))
            queryClient.setQueryData(key, detail(true))
            render('sess-1')
            queryClient.setQueryData(key, detail(false))
            await tick(4_999)
            expect(recoverWindowAfterGapResume).toHaveBeenCalledTimes(1)
            await tick(1)
            expect(recoverWindowAfterGapResume).toHaveBeenCalledTimes(2)
            expect(syncTailMessages).not.toHaveBeenCalled()
        })
    })
})
