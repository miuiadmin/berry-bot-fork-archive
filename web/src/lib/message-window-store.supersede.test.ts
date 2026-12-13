import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from '@/api/client'
import type { DecryptedMessage, MessagesResponse } from '@/types/api'
import {
    TAIL_SYNC_PAGE_TIMEOUT_MESSAGE,
    activateMessageWindow,
    cancelOlderMessageLoad,
    clearMessageWindow,
    fetchNewerMessages,
    fetchOlderMessages,
    getMessageWindowLoadStatus,
    getMessageWindowState,
    loadMessageContext,
    noteSessionTap,
    recoverWindowAfterGapResume,
    setMessageWindowTargetLock,
    subscribeMessageWindow,
    syncTailMessages,
} from '@/lib/message-window-store'

vi.mock('@/lib/telemetryClient', () => ({
    telemetryClient: { capture: vi.fn(), setTrigger: vi.fn() },
    bindTelemetryClient: vi.fn(),
}))

/**
 * A request nobody is waiting for any more is cut where it is, instead of
 * going on reading the line: what the window store does when one sync takes
 * the place of another, when a reset or a targeted load takes the window, and
 * when the reader stops an older page.
 */

const touched = new Set<string>()
function sessionId(name: string): string {
    const id = `supersede-${name}`
    touched.add(id)
    return id
}

type Query = NonNullable<Parameters<ApiClient['getMessages']>[1]>

function rows(from: number, to: number): DecryptedMessage[] {
    return Array.from({ length: to - from + 1 }, (_, index) => {
        const seq = from + index
        return {
            id: `m${seq}`,
            seq,
            localId: null,
            content: { role: 'agent', content: { type: 'text', text: `row ${seq}` } },
            createdAt: seq * 10,
            invokedAt: seq * 10
        } as DecryptedMessage
    })
}

function pageOf(direction: 'latest' | 'after' | 'before', messages: DecryptedMessage[], epoch = 1, fields: Partial<MessagesResponse['page']> = {}): MessagesResponse {
    return {
        messages,
        page: {
            direction, limit: 200, epoch, reset: false,
            nextBeforeAt: null, nextBeforeSeq: null,
            nextAfterAt: null, nextAfterSeq: null, snapshotHeadAt: null, snapshotHeadSeq: null, hasMore: false,
            ...fields
        }
    }
}

const cachedTail = (epoch = 1): MessagesResponse => pageOf('latest', rows(41, 60), epoch, {
    hasMore: true, nextBeforeAt: 410, nextBeforeSeq: 41, snapshotHeadAt: 600, snapshotHeadSeq: 60
})

function createApi(getMessages: ApiClient['getMessages']): ApiClient {
    return { getMessages, getMessageContext: async () => null } as unknown as ApiClient
}

/** A cached window of rows 41..60 read under `epoch`, as a reader comes back to it. */
function persist(id: string, epoch = 1): void {
    sessionStorage.setItem(`hapi:message-window:v3:${id}`, JSON.stringify({
        messages: rows(41, 60),
        hasMore: true,
        oldestPositionAt: 410,
        oldestPositionSeq: 41,
        newestPositionAt: 600,
        newestPositionSeq: 60,
        epoch,
        requiresLatestReset: false
    }))
}

/** The window a landed open leaves: rows 41..60, with an older page still to read. */
async function landedWindow(id: string): Promise<ApiClient> {
    const api = createApi(async (_sessionId, query) => {
        if (query.afterAt !== undefined) return pageOf('after', [], 1, { nextAfterAt: query.afterAt, nextAfterSeq: query.afterSeq })
        return cachedTail()
    })
    await syncTailMessages(api, id)
    return api
}

/** A line that holds every page until it is cut, and notes when each was asked and with what signal. */
function heldLine() {
    const askedAt: number[] = []
    const signals: Array<AbortSignal | undefined> = []
    const api = createApi((_sessionId, _query, signal) => {
        askedAt.push(clock)
        signals.push(signal)
        return new Promise<MessagesResponse>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    })
    return { api, askedAt, signals }
}

/** Fake timers do not move Date here: the tests keep their own clock, advanced with the timers. */
let clock = 0
async function advance(ms: number): Promise<void> {
    clock += ms
    await vi.advanceTimersByTimeAsync(ms)
}

const askedCount = (askedAt: number[]): number => askedAt.length

beforeEach(() => {
    sessionStorage.clear()
    clock = 0
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
})

afterEach(() => {
    for (const id of touched) clearMessageWindow(id)
    touched.clear()
    sessionStorage.clear()
    vi.restoreAllMocks()
    vi.useRealTimers()
})

describe('a tail sync that something supersedes', () => {
    it('has its request cut at once when a re-entry supersedes it, and the re-entry\'s own request leaves without waiting for it', async () => {
        const id = sessionId('reentry')
        persist(id)
        const { api, askedAt, signals } = heldLine()
        // The reader left the page while a plain sync was out: its catch-up from the cached tail.
        void syncTailMessages(api, id)
        await advance(0)
        expect(askedAt).toEqual([0])
        expect(getMessageWindowState(id).preferLatestOnActivation).toBe(false)

        // Back on the page with that request still out: the activation asks for the newest page first.
        activateMessageWindow(id, { reconcileAfterFirstPage: true })
        await advance(0)

        // The request nothing can use any more is cut where it is.
        expect(signals[0]?.aborted).toBe(true)
        // It is not read as a page that never came: it is the supersession that ended it.
        expect((signals[0]?.reason as { superseded?: unknown } | undefined)?.superseded).toBe(true)
        expect((signals[0]?.reason as Error | undefined)?.message).not.toBe(TAIL_SYNC_PAGE_TIMEOUT_MESSAGE)
        // The newest page left at once, not once the old request had come back on its own.
        expect(askedAt).toEqual([0, 0])
        expect(getMessageWindowState(id)).toMatchObject({
            isSyncingTail: true,
            loadFailed: false,
            warning: null,
            preferLatestOnActivation: true
        })
        expect(getMessageWindowLoadStatus(getMessageWindowState(id))).toBe('reconciling')
    })

    it('has its request cut when a gap recovery supersedes it', async () => {
        const id = sessionId('gap')
        persist(id)
        const { api, askedAt, signals } = heldLine()
        void syncTailMessages(api, id)
        await advance(0)

        // The event stream's handshake reports a gap while that sync is out.
        void recoverWindowAfterGapResume(api, id)
        await advance(0)

        expect(signals[0]?.aborted).toBe(true)
        expect(askedAt).toEqual([0, 0])
        expect(getMessageWindowState(id)).toMatchObject({
            isSyncingTail: true,
            pendingGapRecovery: true,
            loadFailed: false,
            warning: null
        })
    })

    it('has its request cut when a targeted load takes the window, leaving neither a failure nor a pending activation', async () => {
        const id = sessionId('targeted')
        persist(id)
        activateMessageWindow(id, { reconcileAfterFirstPage: true })
        const { api, signals } = heldLine()
        void syncTailMessages(api, id)
        await advance(0)

        // A search hit is opened on this session: its load takes the window.
        setMessageWindowTargetLock(id, true)
        expect(signals[0]?.aborted).toBe(true)
        await advance(0)

        expect(getMessageWindowState(id)).toMatchObject({
            isSyncingTail: false,
            loadFailed: false,
            warning: null,
            // The ask for the newest page went with the sync it was for.
            preferLatestOnActivation: false
        })
        expect(getMessageWindowLoadStatus(getMessageWindowState(id))).toBe('ready')
        setMessageWindowTargetLock(id, false)
    })

    it('is superseded by a new tap on the session while nobody is watching it (S14: leave, come back, the open starts over)', async () => {
        const id = sessionId('retap')
        const { api, askedAt, signals } = heldLine()
        const unsubscribe = subscribeMessageWindow(id, () => {})
        void syncTailMessages(api, id)
        await advance(0)
        expect(askedAt).toEqual([0])

        // The reader leaves while the first page is out, then taps the session again.
        unsubscribe()
        noteSessionTap(id)
        expect(signals[0]?.aborted).toBe(true)
        expect(getMessageWindowState(id)).toMatchObject({ isSyncingTail: false, loadFailed: false, warning: null })

        // The new open's own first page leaves at once.
        activateMessageWindow(id, { reconcileAfterFirstPage: true })
        void syncTailMessages(api, id)
        await advance(0)
        expect(askedAt).toEqual([0, 0])
        expect(signals[1]?.aborted).toBe(false)
    })

    it('is left alone by a tap while its page is open: the tap is on what is already being read', async () => {
        const id = sessionId('retap-watched')
        const { api, askedAt, signals } = heldLine()
        const unsubscribe = subscribeMessageWindow(id, () => {})
        void syncTailMessages(api, id)
        await advance(0)

        noteSessionTap(id)
        expect(signals[0]?.aborted).toBe(false)
        expect(getMessageWindowState(id).isSyncingTail).toBe(true)
        expect(askedCount(askedAt)).toBe(1)
        unsubscribe()
    })

    it('goes on reading for a window nobody is watching: a re-entry finds the rows it asked for', async () => {
        const id = sessionId('unwatched')
        let land: (response: MessagesResponse) => void = () => {}
        const signals: Array<AbortSignal | undefined> = []
        const api = createApi((_sessionId, _query, signal) => {
            signals.push(signal)
            return new Promise<MessagesResponse>((resolve, reject) => {
                land = resolve
                signal?.addEventListener('abort', () => reject(signal!.reason), { once: true })
            })
        })
        const unsubscribe = subscribeMessageWindow(id, () => {})
        void syncTailMessages(api, id)
        await advance(0)

        // The reader leaves the page while the first page is out.
        unsubscribe()
        expect(signals[0]?.aborted).toBe(false)

        // The page lands all the same and is kept for the next visit.
        land(pageOf('latest', rows(1, 5)))
        await advance(0)
        expect(getMessageWindowState(id).messages).toHaveLength(5)
        expect(getMessageWindowState(id)).toMatchObject({ isSyncingTail: false, loadFailed: false })
    })

    it('on the wire: the superseded request\'s fetch is cut, and the one after it goes out at once', async () => {
        const originalFetch = globalThis.fetch
        const inits: RequestInit[] = []
        globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
            inits.push(init ?? {})
            return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
            })
        }) as unknown as typeof globalThis.fetch
        const id = sessionId('wire')
        try {
            persist(id)
            const api = new ApiClient('test-token')
            void syncTailMessages(api, id)
            await advance(0)
            activateMessageWindow(id, { reconcileAfterFirstPage: true })
            await advance(0)

            expect(inits).toHaveLength(2)
            expect(inits[0]!.signal?.aborted).toBe(true)
            expect(inits[1]!.signal?.aborted).toBe(false)
        } finally {
            globalThis.fetch = originalFetch
        }
    })
})

describe('a paging request that nothing is waiting for any more', () => {
    it('survives an ordinary tail tick but a structural clear cancels both lanes', async () => {
        const id = sessionId('older-superseded')
        await landedWindow(id)
        const { api, signals } = heldLine()

        const loading = fetchOlderMessages(api, id)
        await advance(0)
        expect(getMessageWindowState(id).isLoadingMore).toBe(true)

        void syncTailMessages(api, id)
        await advance(0)
        expect(signals[0]?.aborted).toBe(false)
        expect(signals[1]?.aborted).toBe(false)
        clearMessageWindow(id)
        expect(signals[0]?.aborted).toBe(true)
        expect(signals[1]?.aborted).toBe(true)
        expect(await loading).toEqual({ kind: 'stopped', reason: 'invalidated' })
        expect(getMessageWindowState(id)).toMatchObject({ isLoadingMore: false, warning: null, loadFailed: false })
    })

    it('is cut when the reader stops the older page', async () => {
        const id = sessionId('older-stopped')
        await landedWindow(id)
        const { api, signals } = heldLine()

        const loading = fetchOlderMessages(api, id)
        await advance(0)
        cancelOlderMessageLoad(id)

        expect(signals[0]?.aborted).toBe(true)
        expect(await loading).toEqual({ kind: 'stopped', reason: 'invalidated' })
        expect(getMessageWindowState(id)).toMatchObject({ isLoadingMore: false, warning: null })
    })

    it('is cut when the reader stops a newer page or a search context load', async () => {
        const id = sessionId('newer-and-context')
        const contextSignals: Array<AbortSignal | undefined> = []
        const contextApi = {
            getMessages: vi.fn(),
            getMessageContext: vi.fn((_sessionId: string, _messageId: string, options?: { signal?: AbortSignal }) => {
                contextSignals.push(options?.signal)
                return new Promise((_resolve, reject) => {
                    options?.signal?.addEventListener('abort', () => reject(options.signal!.reason), { once: true })
                })
            })
        } as unknown as ApiClient

        const loadingContext = loadMessageContext(contextApi, id, 'm10')
        await advance(0)
        expect(getMessageWindowState(id).isLoadingMore).toBe(true)
        cancelOlderMessageLoad(id)

        expect(contextSignals[0]?.aborted).toBe(true)
        expect(await loadingContext).toBe(false)
        expect(getMessageWindowState(id)).toMatchObject({ isLoadingMore: false, warning: null })

        // Now land a context window that has newer rows ahead, then abort fetchNewerMessages.
        const landedContextApi = {
            getMessages: vi.fn(),
            getMessageContext: vi.fn(async () => ({
                targetMessageId: 'm10',
                messages: rows(8, 12),
                page: {
                    direction: 'before' as const,
                    limit: 5,
                    epoch: 1,
                    reset: false,
                    nextBeforeAt: 80,
                    nextBeforeSeq: 8,
                    nextAfterAt: 120,
                    nextAfterSeq: 12,
                    snapshotHeadAt: 600,
                    snapshotHeadSeq: 60,
                    hasMore: true
                }
            }))
        } as unknown as ApiClient
        const loaded = loadMessageContext(landedContextApi, id, 'm10')
        await advance(0)
        expect(await loaded).toBe(true)

        const { api: newerApi, signals: newerSignals } = heldLine()
        const loadingNewer = fetchNewerMessages(newerApi, id)
        await advance(0)
        cancelOlderMessageLoad(id)

        expect(newerSignals[0]?.aborted).toBe(true)
        expect(await loadingNewer).toEqual({ kind: 'stopped', reason: 'invalidated' })
        expect(getMessageWindowState(id)).toMatchObject({ isLoadingMore: false, warning: null })
    })
})

describe('the activation\'s ask for the newest page', () => {
    it('is kept across a sync that failed, so the open is tried again as the open it was', async () => {
        const id = sessionId('ask-kept')
        persist(id)
        activateMessageWindow(id, { reconcileAfterFirstPage: true })
        const queries: Query[] = []
        let fail = true
        const api = createApi(async (_sessionId, query) => {
            queries.push(query)
            if (fail) throw new Error('Failed to fetch')
            if (query.afterAt !== undefined) return pageOf('after', [], 1, { nextAfterAt: query.afterAt, nextAfterSeq: query.afterSeq })
            return query.limit === 20 ? pageOf('latest', rows(51, 66), 1, { snapshotHeadAt: 660, snapshotHeadSeq: 66 }) : cachedTail()
        })

        void syncTailMessages(api, id)
        await advance(0)
        expect(getMessageWindowLoadStatus(getMessageWindowState(id))).toBe('failed')
        expect(getMessageWindowState(id).preferLatestOnActivation).toBe(true)

        // Tried again as the open it was: the newest twenty rows first, then the catch-up and
        // the page the open reconciles with. Not the whole page first.
        fail = false
        await syncTailMessages(api, id)
        await advance(0)
        expect(queries.map((query) => query.limit)).toEqual([20, 20, 200, 200])
        expect(getMessageWindowState(id).preferLatestOnActivation).toBe(false)
        expect(getMessageWindowLoadStatus(getMessageWindowState(id))).toBe('ready')
    })

    it('is dropped when a targeted load takes the window, with no request out', () => {
        const id = sessionId('ask-dropped')
        persist(id)
        activateMessageWindow(id, { reconcileAfterFirstPage: true })
        expect(getMessageWindowState(id).preferLatestOnActivation).toBe(true)

        // A search hit is opened on this session before the open's first page was asked for.
        setMessageWindowTargetLock(id, true)

        // Nothing will fetch that page now: the window is a history context until the reader
        // returns to its tail, and is not to go on saying it is fetching the latest.
        expect(getMessageWindowState(id).preferLatestOnActivation).toBe(false)
        setMessageWindowTargetLock(id, false)
    })
})
