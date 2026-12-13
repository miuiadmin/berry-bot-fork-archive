import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    ApiClient,
    PREFETCHED_PAGE_TTL_MAX_MS,
    PREFETCHED_PAGE_TTL_MS,
    SupersededRequestError,
} from './client'
import { RECONCILE_MIN_LABELLED_ROWS, markReconcilePage, resetReconcilePageForTests } from './reconcilePage'
import type { MessagesResponse } from '@/types/api'

function row(id: string, text: string, rowHash?: string) {
    return { id, seq: 1, localId: null, content: { role: 'user', content: { type: 'text', text } }, createdAt: 1000, ...(rowHash ? { rowHash } : {}) }
}

function body(messages: unknown[], pageOverride: Partial<MessagesResponse['page']> = {}): MessagesResponse {
    return {
        messages: messages as MessagesResponse['messages'],
        page: {
            direction: 'latest', limit: 200, epoch: 3, reset: false,
            nextBeforeSeq: 7, nextBeforeAt: 900, nextAfterSeq: null, nextAfterAt: null,
            snapshotHeadSeq: 12, snapshotHeadAt: 1500, hasMore: true,
            ...pageOverride
        }
    }
}

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 })

/** A window with enough fingerprinted rows for its open to be reconciled by list. */
function heldWindow() {
    return new Map(Array.from({ length: RECONCILE_MIN_LABELLED_ROWS }, (_, i) => [`filler-${i}`, `f${`${i}`.padStart(11, '0')}`] as [string, string]))
}

/**
 * How long a page started on the tap — the first page, the reconcile's
 * fingerprint list — waits for the session to ask for it. On a line that
 * answers quickly five seconds is plenty; on a slow one the first page alone
 * can take longer than that, and the list that landed next to it was thrown
 * away and asked for again the moment it was wanted (measured: the list came
 * at 452 ms, the first page at 6 s, and the list was read twice).
 */
describe('ApiClient prefetch: how long a page nobody took yet waits', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>
    let now: number
    const urls = () => fetchMock.mock.calls.map((call) => String(call[0]))
    /** How many times the reconcile's fingerprint list itself was read (not the rows that differ). */
    const listReads = () => urls().filter((url) => new URL(url, 'https://hub.example').searchParams.has('manifestAnyEpoch')).length

    beforeEach(() => {
        originalFetch = globalThis.fetch
        fetchMock = vi.fn(() => Promise.resolve(json(body([]))))
        globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
        resetReconcilePageForTests()
        now = 1_000_000
        vi.spyOn(Date, 'now').mockImplementation(() => now)
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
        vi.restoreAllMocks()
        resetReconcilePageForTests()
    })

    /** A tap on `sessionId`: its first page and, for a window worth a list, the list. */
    function tap(api: ApiClient, sessionId: string, firstPage: Promise<Response>, list: Response | Promise<Response>) {
        fetchMock
            .mockImplementationOnce(() => firstPage)
            .mockImplementationOnce(() => list)
        api.prefetchMessages(sessionId, { limit: 20 })
        api.prefetchReconcileManifest(sessionId, 3)
    }

    it('keeps the fingerprint list for the reconcile when the first page was slow to come', async () => {
        let landFirst: () => void = () => {}
        const firstPage = new Promise<Response>((resolve) => { landFirst = () => resolve(json(body([row('a', 'a', 'aaaaaaaaaaaa')]))) })
        const api = new ApiClient('test-token')
        tap(api, 'session-1', firstPage, json(body([], { rowHashes: [{ id: 'a', hash: 'aaaaaaaaaaaa' }] })))
        // The session page asks for its first page while it is still out, as it does right after the tap.
        const asked = api.getMessages('session-1', { limit: 20 })
        await Promise.resolve()

        // The list came at once; the first page took six seconds on this line.
        now += 6_000
        landFirst()
        expect(await asked).toEqual(body([row('a', 'a', 'aaaaaaaaaaaa')]))
        markReconcilePage('session-1', { epoch: 3, rows: heldWindow() })

        // The reconcile takes the list that was started on the tap: it is not asked for again.
        const reconciled = await api.getMessages('session-1', { limit: 200 })
        expect(reconciled.page.rowHashes).toEqual([{ id: 'a', hash: 'aaaaaaaaaaaa' }])
        expect(listReads()).toBe(1)
    })

    it('hands a low-priority in-flight warmup to a tap once; stopping background work cannot abort it', async () => {
        const api = new ApiClient('token')
        const background = new AbortController()
        const page = body([row('w', 'warm')])
        let land!: (v: Response) => void
        fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { land = resolve }))
        const warm = api.warmMessages('s', { limit: 20 }, 'v1', background.signal)
        const same = api.warmMessages('s', { limit: 20 }, 'v1', background.signal)
        api.prefetchMessages('s', { limit: 20 })
        background.abort()
        api.reconcileWarmMessages(new Map())
        const open = api.getMessages('s', { limit: 20 })
        expect(urls()).toEqual(['/api/sessions/s/messages?limit=20&minConversation=1&withRowHashes=1'])
        expect(fetchMock.mock.calls[0]![1].priority).toBe('low')
        expect(fetchMock.mock.calls[0]![1].signal.aborted).toBe(false)
        land(json(page))
        await Promise.all([warm, same])
        expect(await open).toEqual(page)
        await api.getMessages('s', { limit: 20 })
        expect(urls()).toHaveLength(2)
    })

    it('cancels a speculative GET stalled before headers and retries exactly once with normal priority', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        try {
            const api = new ApiClient('token')
            fetchMock.mockImplementationOnce((_: string, options: RequestInit) => new Promise<Response>((_, reject) => {
                options.signal!.addEventListener('abort', () => reject(options.signal!.reason))
            }))
            const warming = api.warmMessages('s', { limit: 20 }, 'v1', new AbortController().signal)
            api.prefetchMessages('s', { limit: 20 })
            const open = api.getMessages('s', { limit: 20 })
            await vi.advanceTimersByTimeAsync(349)
            expect(urls()).toHaveLength(1)
            await vi.advanceTimersByTimeAsync(2)
            expect(fetchMock.mock.calls[0]![1].signal.aborted).toBe(true)
            expect(fetchMock.mock.calls[1]![1].priority).not.toBe('low')
            expect(await open).toEqual(body([]))
            await warming
            expect(urls()).toHaveLength(2)
        } finally { vi.useRealTimers() }
    })

    it('does not cancel a slow body if the speculative request has already received headers', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        try {
            const api = new ApiClient('token')
            let finish!: () => void
            const stream = new ReadableStream({ start(c) {
                finish = () => { c.enqueue(new TextEncoder().encode(JSON.stringify(body([])))); c.close() }
            } })
            fetchMock.mockResolvedValueOnce(new Response(stream))
            const warming = api.warmMessages('s', { limit: 20 }, 'v1', new AbortController().signal)
            api.prefetchMessages('s', { limit: 20 })
            const open = api.getMessages('s', { limit: 20 })
            await vi.advanceTimersByTimeAsync(1000)
            expect(fetchMock.mock.calls[0]![1].signal.aborted).toBe(false)
            finish()
            expect(await open).toEqual(body([]))
            await warming
            expect(urls()).toHaveLength(1)
        } finally { vi.useRealTimers() }
    })

    it('does not replace a tap that is already on the wire or give background data to a validation', async () => {
        const api = new ApiClient('token')
        const opts = { limit: 20 }
        const signal = new AbortController().signal
        api.prefetchMessages('s', opts)
        await api.warmMessages('s', opts, 'v1', signal)
        await api.getMessages('s', opts)
        expect(urls()).toHaveLength(1)
        await api.warmMessages('s', opts, 'v2', signal)
        await api.getMessages('s', opts)
        expect(urls()).toHaveLength(3)
    })

    it('reuses settled warm pages beyond the tap TTL, but rejects expired, oversized, outdated or foreign entries', async () => {
        let token = 'A'
        const api = new ApiClient(token, { getToken: () => token })
        const opts = { limit: 20 }
        const warm = () => api.warmMessages('s', opts, 'v1', new AbortController().signal)
        const open = () => { api.prefetchMessages('s', opts); return api.getMessages('s', opts) }
        await warm()
        now += PREFETCHED_PAGE_TTL_MS + 1
        await open()
        expect(urls()).toHaveLength(1)
        await warm()
        now += 30_001
        await open()
        expect(urls()).toHaveLength(3)
        await warm()
        api.reconcileWarmMessages(new Map([['s', 'v2']]))
        await open()
        expect(urls()).toHaveLength(5)
        await warm()
        token = 'B'
        await open()
        expect(urls()).toHaveLength(7)
        fetchMock.mockResolvedValueOnce(json(body([row('w', 'x'.repeat(600_000))])))
        await warm()
        expect((await open()).messages).toHaveLength(0)
        expect(urls()).toHaveLength(9)
    })

    it('discards a warm response when SSE advances the summary after the tap but before delivery', async () => {
        const api = new ApiClient('token')
        const opts = { limit: 20 }
        let current = true
        let land!: (v: Response) => void
        fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { land = resolve }))
        const warm = api.warmMessages('s', opts, 'v1', new AbortController().signal, () => current)
        api.prefetchMessages('s', opts)
        api.prefetchMessages('s', opts)
        const page = api.getMessages('s', opts)
        expect(urls()).toHaveLength(1)
        current = false
        land(json(body([row('old', 'stale')])))
        await warm
        expect((await page).messages).toEqual([])
        expect(urls()).toHaveLength(2)
    })

    it('does not extend the original warm deadline by promoting it just before expiry', async () => {
        const api = new ApiClient('token')
        const opts = { limit: 20 }
        await api.warmMessages('s', opts, 'v1', new AbortController().signal)
        now += 29_999
        api.prefetchMessages('s', opts)
        expect(urls()).toHaveLength(1)
        now += 2
        await api.getMessages('s', opts)
        expect(urls()).toHaveLength(2)
    })

    it('bounds retained speculative pages without evicting an unrelated foreground tap', async () => {
        const api = new ApiClient('token')
        const opts = { limit: 20 }
        api.prefetchMessages('active', opts)
        for (let i = 0; i < 51; i++) await api.warmMessages(String(i), opts, 'v1', new AbortController().signal)
        await api.getMessages('active', opts)
        api.prefetchMessages('50', opts)
        await api.getMessages('50', opts)
        expect(urls()).toHaveLength(52)
        api.prefetchMessages('0', opts)
        await api.getMessages('0', opts)
        expect(urls()).toHaveLength(53)
    })

    it('retries once on the foreground when its borrowed warmup fails', async () => {
        const api = new ApiClient('token')
        const opts = { limit: 20 }
        fetchMock.mockResolvedValueOnce(new Response('not ready', { status: 503 }))
        const warm = api.warmMessages('s', opts, 'v1', new AbortController().signal)
        api.prefetchMessages('s', opts)
        expect(await api.getMessages('s', opts)).toEqual(body([]))
        await warm
        expect(urls()).toHaveLength(2)
    })

    it('waits the usual five seconds on a line that answers quickly', async () => {
        const api = new ApiClient('test-token')
        tap(api, 'session-1', Promise.resolve(json(body([row('a', 'a', 'aaaaaaaaaaaa')]))), json(body([], { rowHashes: [{ id: 'a', hash: 'aaaaaaaaaaaa' }] })))
        expect(await api.getMessages('session-1', { limit: 20 })).toEqual(body([row('a', 'a', 'aaaaaaaaaaaa')]))

        expect(api.getPrefetchedPageTtlMs()).toBe(PREFETCHED_PAGE_TTL_MS)
        // The session asked for the reconcile a moment too late: the list is read again.
        now += PREFETCHED_PAGE_TTL_MS + 1
        markReconcilePage('session-1', { epoch: 3, rows: heldWindow() })
        await api.getMessages('session-1', { limit: 200 })
        expect(listReads()).toBe(2)
    })

    it('waits no longer than the maximum, however slow the line showed itself to be', async () => {
        let landFirst: () => void = () => {}
        const firstPage = new Promise<Response>((resolve) => { landFirst = () => resolve(json(body([row('a', 'a', 'aaaaaaaaaaaa')]))) })
        const api = new ApiClient('test-token')
        tap(api, 'session-1', firstPage, json(body([], { rowHashes: [{ id: 'a', hash: 'aaaaaaaaaaaa' }] })))
        const asked = api.getMessages('session-1', { limit: 20 })
        await Promise.resolve()

        // A minute for the first page. What the tap started waits its maximum after that, and no more:
        // a list from a minute ago is not the conversation as it is now.
        now += 60_000
        landFirst()
        await asked
        expect(api.getPrefetchedPageTtlMs()).toBe(PREFETCHED_PAGE_TTL_MAX_MS)

        fetchMock.mockResolvedValueOnce(json(body([], { rowHashes: [{ id: 'a', hash: 'aaaaaaaaaaaa' }] })))
        api.prefetchReconcileManifest('session-1', 3)
        now += PREFETCHED_PAGE_TTL_MAX_MS + 1
        markReconcilePage('session-1', { epoch: 3, rows: heldWindow() })
        await api.getMessages('session-1', { limit: 200 })
        expect(urls()).toHaveLength(4)
    })

    it('shrinks the wait back to the default once the line speeds up again', async () => {
        const api = new ApiClient('test-token')
        // One slow GET widens the TTL well past the 5 s default.
        let landSlow: () => void = () => {}
        fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => {
            landSlow = () => resolve(json(body([])))
        }))
        const slow = api.getMessages('session-1', { limit: 20 })
        now += 8_000
        landSlow()
        await slow
        expect(api.getPrefetchedPageTtlMs()).toBe(PREFETCHED_PAGE_TTL_MAX_MS)

        // Several fast GETs bring the estimate back down to the default 5 s floor.
        for (let i = 0; i < 6; i += 1) {
            fetchMock.mockImplementationOnce(() => {
                now += 100
                return Promise.resolve(json(body([])))
            })
            await api.getMessages('session-1', { limit: 20 })
        }
        expect(api.getPrefetchedPageTtlMs()).toBe(PREFETCHED_PAGE_TTL_MS)
    })

    it('cuts a prefetched page it drops as expired while its request is still out, and that cut is not read as a failure of the line', async () => {
        const signals: Array<AbortSignal | undefined> = []
        fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
            signals.push(init?.signal ?? undefined)
            return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
            })
        })
        const api = new ApiClient('test-token')

        api.prefetchReconcileManifest('session-1', 3)
        now += PREFETCHED_PAGE_TTL_MS + 1
        api.prefetchMessages('session-2', { limit: 20 })

        expect(signals[0]!.aborted).toBe(true)
        expect(signals[0]!.reason).toBeInstanceOf(SupersededRequestError)
        expect(signals[1]!.aborted).toBe(false)
    })
})
