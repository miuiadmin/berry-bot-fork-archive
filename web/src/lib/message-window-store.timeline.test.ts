import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage, MessagesResponse } from '@/types/api'
import {
    activateMessageWindow, clearMessageWindow, fetchNewerMessages, fetchOlderMessages,
    hydrateMessageWindowFromIdb, windowNeedsReconcile,
    getMessageWindowState, getTimelineView, ingestIncomingMessages, recoverWindowAfterGapResume,
    setMessageViewMode, syncTailMessages
} from './message-window-store'

import { installFakeIndexedDb } from './offlineCache.testHelper'
import { getActiveOfflineCacheScope, resetOfflineCacheForTests, setActiveOfflineCacheScope, writeOfflineWindow } from './offlineCache'
import { hasWarmSessionPage, saveWarmSessionPage } from './warmSessionCache'

const session = 'timeline-integration'
function row(seq: number, text = String(seq)): DecryptedMessage {
    return {
        id: `r${seq}`, seq, createdAt: seq * 10, invokedAt: seq * 10, localId: null,
        content: { role: 'user', content: { type: 'text', text } }
    }
}
function numbers(start: number, end: number) {
    return Array.from({ length: end - start + 1 }, (_, i) => start + i)
}
function hub(head: number, payload = '') {
    const server = { head }
    const getMessages = vi.fn(async (_session: string, query: Parameters<ApiClient['getMessages']>[1] = {}, _signal?: AbortSignal): Promise<MessagesResponse> => {
        const upper = Math.min(server.head, query.untilSeq ?? server.head)
        const limit = query.limit ?? 200
        const after = query.afterSeq != null
        const end = after ? Math.min(query.afterSeq! + limit, upper) : (query.beforeSeq ?? upper + 1) - 1
        const start = after ? query.afterSeq! + 1 : Math.max(1, end - limit + 1)
        return {
            messages: numbers(start, end).map(n => row(n, payload || String(n))),
            page: {
                direction: after ? 'after' : query.beforeSeq == null ? 'latest' : 'before',
                epoch: 1, reset: false, limit, hasMore: after ? end < upper : start > 1,
                nextBeforeAt: after ? null : start * 10, nextBeforeSeq: after ? null : start,
                nextAfterAt: after ? end * 10 : null, nextAfterSeq: after ? end : null,
                snapshotHeadAt: upper * 10, snapshotHeadSeq: upper
            }
        }
    })
    return { server, getMessages, api: { getMessages } as unknown as ApiClient }
}
const ids = () => getMessageWindowState(session).messages.map(m => m.seq)
afterEach(() => clearMessageWindow(session))

describe('timeline: independently ordered history and tail reads', () => {
    it.each([102, 302, 1102])('observing %i over SSE does not certify the missing interval', async head => {
        const { server, api, getMessages } = hub(100)
        await syncTailMessages(api, session)
        setMessageViewMode(session, 'history')
        server.head = head
        ingestIncomingMessages(session, [row(head)])
        expect(ids()).toContain(head)
        expect(windowNeedsReconcile(session)).toBe(true)
        if (head === 302) await recoverWindowAfterGapResume(api, session)
        else await syncTailMessages(api, session)
        expect(getMessages.mock.calls[1]?.[1]).toMatchObject({ afterSeq: 100, afterAt: 1000 })
        expect(ids()).toEqual(numbers(81, head))
        expect(windowNeedsReconcile(session)).toBe(false)
        if (head > 300) expect(getMessages.mock.calls[2]?.[1]).toMatchObject({ untilSeq: head, untilAt: head * 10 })
    })

    it.each(['OTS', 'OST', 'TOS', 'TSO', 'SOT', 'STO'])('older / tail / stream order %s', async order => {
        const { api, getMessages, server } = hub(100)
        await syncTailMessages(api, session)
        setMessageViewMode(session, 'history')
        const read = getMessages.getMockImplementation()!
        let finishOlder!: () => void
        let finishTail!: () => void
        getMessages.mockImplementationOnce(async (...args) => {
            const page = read(...args)
            await new Promise<void>(resolve => { finishOlder = resolve })
            return page
        }).mockImplementationOnce(async (...args) => {
            const page = read(...args)
            await new Promise<void>(resolve => { finishTail = resolve })
            return page
        })
        const older = fetchOlderMessages(api, session)
        server.head = 101
        const tail = syncTailMessages(api, session)
        for (const step of order) {
            if (step === 'S') ingestIncomingMessages(session, [row(102)])
            if (step === 'O') {
                finishOlder()
                expect((await older).kind).toBe('applied')
            }
            if (step === 'T') { finishTail(); await tail }
        }
        expect(ids()).toEqual(numbers(1, 102))
        server.head = 102
        await syncTailMessages(api, session)
        expect(getMessages.mock.calls.at(-1)?.[1]).toMatchObject({ afterAt: 1010, afterSeq: 101 })
    })

    it.each([true, false])('keeps both ends through a live append and sync (open reconcile: %s)', async reconcile => {
        const { api, server } = hub(1000)
        if (reconcile) activateMessageWindow(session, { reconcileAfterFirstPage: true })
        await syncTailMessages(api, session)
        if (reconcile) await syncTailMessages(api, session)
        setMessageViewMode(session, 'history')
        for (let i = 0; i < 3; i++) expect((await fetchOlderMessages(api, session)).kind).toBe('applied')
        const before = ids()
        expect(before[0]).toBe(reconcile ? 201 : 381)
        server.head = 1001
        ingestIncomingMessages(session, [row(1001)])
        await syncTailMessages(api, session)
        expect(ids()).toEqual([...before, 1001])
        expect(getMessageWindowState(session)).toMatchObject({ viewMode: 'history', requiresLatestReset: false })
    })

    it('2,000 rows: navigate the cached middle and return without network or a tail reset', async () => {
        const { api, server, getMessages } = hub(2000)
        await syncTailMessages(api, session)
        setMessageViewMode(session, 'history')
        for (let i = 0; i < 10; i++) {
            expect((await fetchOlderMessages(api, session)).kind).toBe('applied')
        }
        expect(ids()).toEqual(numbers(1, 2000))
        const first = getTimelineView(session)
        expect(first.messages.length).toBeLessThanOrEqual(800)
        expect(first.messages[380]?.id).toBe('r381')
        expect(first.hasMoreNewer).toBe(true)
        server.head = 2002
        ingestIncomingMessages(session, [row(2002)])
        await syncTailMessages(api, session)
        expect(getTimelineView(session).messages[380]?.id).toBe('r381')
        expect(ids()).toEqual(numbers(1, 2002))
        getMessages.mockClear()
        for (let i = 0; i < 12 && getTimelineView(session).hasMoreNewer; i++) {
            const current = getTimelineView(session)
            const anchor = current.messages.at(-3)!.id
            const next = await fetchNewerMessages(api, session, { resolvePreserveMessageId: () => anchor })
            expect(next.kind).not.toBe('stopped')
            expect(getTimelineView(session).messages.some(m => m.id === anchor)).toBe(true)
            expect(getTimelineView(session).historyVersion).toBe(current.historyVersion + 1)
        }
        expect(getTimelineView(session).hasMoreNewer).toBe(false)
        setMessageViewMode(session, 'tail')
        expect(getTimelineView(session).messages.at(-1)?.seq).toBe(2002)
        setMessageViewMode(session, 'history')
        const before = getTimelineView(session)
        const check = vi.fn(() => true)
        expect((await fetchOlderMessages(api, session, { onBeforeApply: check })).kind).toBe('applied')
        expect(check).toHaveBeenCalledWith(before.historyVersion + 1)
        expect(getTimelineView(session).messages[0]!.seq).toBeLessThan(before.messages[0]!.seq!)
        expect(getMessages).not.toHaveBeenCalled()
    })

    it('a late edit over SSE beats the slow REST copy and does not certify a read receipt', async () => {
        const { api, getMessages, server } = hub(100)
        await syncTailMessages(api, session)
        server.head = 101
        const read = getMessages.getMockImplementation()!
        let release!: () => void
        getMessages.mockImplementationOnce(async (...args) => {
            const page = read(...args)
            await new Promise<void>(resolve => { release = resolve })
            return page
        })
        const sync = syncTailMessages(api, session)
        ingestIncomingMessages(session, [{ ...row(101, 'newer'), contentRevision: 2 }])
        expect(getTimelineView(session).readThroughRevision).toBeUndefined()
        release()
        await sync
        expect(getTimelineView(session).messages.at(-1)?.content).toEqual(row(101, 'newer').content)
    })

    it('a history request can start after a normal tail tick, and an unchanged before cursor stops', async () => {
        const { api, getMessages } = hub(100)
        await syncTailMessages(api, session)
        const read = getMessages.getMockImplementation()!
        let release!: () => void
        getMessages.mockImplementationOnce(async (...args) => {
            const page = read(...args)
            await new Promise<void>(resolve => { release = resolve })
            return page
        })
        const sync = syncTailMessages(api, session)
        const stalled = await read(session, { limit: 20 })
        stalled.page.direction = 'before'
        getMessages.mockResolvedValueOnce(stalled)
        const load = await fetchOlderMessages(api, session)
        release()
        await sync
        expect(load.kind).toBe('failed')
        expect(getMessageWindowState(session).pageLoadError?.kind).toBe('older')
        expect(ids()).toEqual(numbers(81, 100))
    })

    it('uses prewarmed rows for provisional paint only; a real first page replaces them', async () => {
        const fake = installFakeIndexedDb()
        try {
            const scope = getActiveOfflineCacheScope()
            const { api, getMessages } = hub(200)
            const seed = await getMessages(session, { beforeSeq: 101, limit: 20 })
            seed.page.direction = 'latest'
            await saveWarmSessionPage(scope, session, 'first', seed)
            expect(await hasWarmSessionPage(scope, session, 'first')).toBe(true)
            expect(await hasWarmSessionPage(scope, session, 'changed')).toBe(false)
            expect(await hydrateMessageWindowFromIdb(session)).toBe(true)
            expect(getTimelineView(session).messages[0]?.seq).toBe(81)
            expect(getTimelineView(session).readThroughRevision).toBeUndefined()
            expect(ids()).toEqual([])
            await syncTailMessages(api, session)
            expect(getMessages.mock.calls[1]?.[1]).toEqual({ limit: 20 })
            expect(ids()).toEqual(numbers(181, 200))
            expect(getTimelineView(session).messages[0]?.seq).toBe(181)
        } finally {
            resetOfflineCacheForTests()
            fake.restore()
        }
    })

    it('scope change stops both in-flight reads and fences the next tenant even with identical ids', async () => {
        const { api, getMessages } = hub(100)
        await syncTailMessages(api, session)
        const never = () => new Promise<MessagesResponse>(() => {})
        getMessages.mockImplementationOnce(never).mockImplementationOnce(never)
        const history = fetchOlderMessages(api, session)
        const tail = syncTailMessages(api, session)
        const scope = getActiveOfflineCacheScope()
        try {
            setActiveOfflineCacheScope('different-tenant')
            expect(getMessages.mock.calls[1]?.[2]?.aborted).toBe(true)
            expect(getMessages.mock.calls[2]?.[2]?.aborted).toBe(true)
            await Promise.all([history, tail])
            expect(ids()).toEqual([])
            expect(getMessageWindowState(session).warning).toBeNull()
        } finally { setActiveOfflineCacheScope(scope) }
    })

    it('reattaches disk history on a verified cold overlap while a later epoch stays separate', async () => {
        const fake = installFakeIndexedDb()
        try {
            const scope = getActiveOfflineCacheScope()
            const { api, getMessages } = hub(1000)
            const read = getMessages.getMockImplementation()!
            for (const epoch of [1, 2]) {
                const id = `${session}-disk-${epoch}`
                expect(await writeOfflineWindow(scope, id, {
                    messages: numbers(1, 1000).map(n => row(n)), epoch, bufferedHistory: true,
                    oldestPositionAt: 10, oldestPositionSeq: 1, newestPositionAt: 10000, newestPositionSeq: 1000,
                    verifiedThrough: { at: 10000, seq: 1000 }, hasMore: false
                })).toBe(true)
                let release!: () => void
                getMessages.mockImplementationOnce(async (...args) => {
                    await new Promise<void>(resolve => { release = resolve })
                    return read(...args)
                })
                const opening = syncTailMessages(api, id)
                expect(await hydrateMessageWindowFromIdb(id)).toBe(true)
                expect(getTimelineView(id).readThroughRevision).toBeUndefined()
                release()
                await opening
                expect(getMessageWindowState(id).messages.length).toBe(epoch === 1 ? 1000 : 20)
                expect(getTimelineView(id).messages.at(-1)?.seq).toBe(1000)
                clearMessageWindow(id)
            }
        } finally {
            resetOfflineCacheForTests()
            fake.restore()
        }
    })
})


// At 4K UTF-16 characters per row, 820 messages cross the byte budget
// independent of the DOM limit. No search or context jump is involved.
async function pressuredHistory() {
    const fixture = hub(2000, 'x'.repeat(4096))
    await syncTailMessages(fixture.api, session)
    setMessageViewMode(session, 'history')
    for (let page = 0; page < 8; page++) {
        expect((await fetchOlderMessages(fixture.api, session)).kind).toBe('applied')
    }
    expect(getTimelineView(session).messages[0]?.seq).toBe(381)
    expect(getTimelineView(session).hasMoreNewer).toBe(true)
    fixture.getMessages.mockClear()
    return fixture
}

describe('timeline under cache pressure', () => {
    it('continues incremental checks without moving the reader or claiming a read receipt', async () => {
        const { api, server, getMessages } = await pressuredHistory()
        const pinned = getTimelineView(session)
        server.head = 2002
        ingestIncomingMessages(session, [row(2002)])
        await syncTailMessages(api, session)
        expect(getMessages.mock.calls[0]?.[1]).toMatchObject({ afterSeq: 2000 })
        expect(ids().slice(-3)).toEqual([2000, 2001, 2002])
        server.head = 2003
        await recoverWindowAfterGapResume(api, session)
        const checked = getTimelineView(session)
        expect(checked.messages).toBe(pinned.messages)
        expect(checked.messagesVersion).toBe(pinned.messagesVersion)
        expect(checked.readThroughRevision).toBeUndefined()
        expect(checked.requiresLatestReset).toBe(false)
        expect(checked.hasMoreNewer).toBe(true)
        setMessageViewMode(session, 'tail')
        expect(getTimelineView(session).messages.at(-1)?.seq).toBe(2003)
        await syncTailMessages(api, session)
        expect(getMessages.mock.calls.at(-1)?.[1]).toMatchObject({ afterSeq: 2003 })
    })

    it('pages the evicted middle in both directions while the tail is independently changing', async () => {
        const { api, server, getMessages } = await pressuredHistory()
        const before = getTimelineView(session).messages.at(-1)!.seq!
        expect((await fetchOlderMessages(api, session)).kind).toBe('applied')
        expect(getMessages.mock.calls[0]?.[1]).toMatchObject({ beforeSeq: 381 })
        expect(getTimelineView(session).messages.at(-1)!.seq).toBeLessThan(before)
        const observed = new Set(getTimelineView(session).messages.map(m => m.seq))
        for (let page = 0; page < 12 && getTimelineView(session).hasMoreNewer; page++) {
            const anchor = getTimelineView(session).messages.at(-5)!.id
            const reading = fetchNewerMessages(api, session, { resolvePreserveMessageId: () => anchor })
            if (!page) {
                server.head = 2002
                await syncTailMessages(api, session)
            }
            expect((await reading).kind).not.toBe('stopped')
            const view = getTimelineView(session)
            expect(view.messages.some(row => row.id === anchor)).toBe(true)
            for (const message of view.messages) observed.add(message.seq)
        }
        expect(getTimelineView(session).hasMoreNewer).toBe(false)
        expect([...observed]).toEqual(numbers(181, 2002))
        // 1981-2002 are already in the verified tail segment; no second GET.
        expect(getMessages.mock.calls.some(([, q]) => q?.afterSeq === 1980)).toBe(false)
        expect(getMessages.mock.calls.some(([, q]) => q?.afterSeq === 2000)).toBe(true)
    })

    it('replaces only the live interval when a long gap exceeds the catch-up page limit', async () => {
        const { api, server, getMessages } = await pressuredHistory()
        const pinned = getTimelineView(session)
        server.head = 3100
        await syncTailMessages(api, session)
        expect(getTimelineView(session).messages[0]?.seq).toBe(381)
        expect(getTimelineView(session).messages).toBe(pinned.messages)
        expect(ids().at(-1)).toBe(3100)
        expect(getMessages.mock.calls).toHaveLength(4)
        expect(getMessages.mock.calls[3]?.[1]).toEqual({ limit: 200 })
        expect(getTimelineView(session).hasMoreNewer).toBe(true)
    })

    it('discards the pinned segment and cancels its requests on an authoritative reset', async () => {
        const { api, getMessages } = await pressuredHistory()
        const fresh = await hub(4).getMessages(session, {})
        fresh.page.epoch = 2
        fresh.page.reset = true
        getMessages.mockImplementationOnce(() => new Promise<MessagesResponse>(() => {})).mockResolvedValueOnce(fresh)
        const pending = fetchNewerMessages(api, session)
        await syncTailMessages(api, session)
        expect(getMessages.mock.calls[0]?.[2]?.aborted).toBe(true)
        expect((await pending).kind).toBe('stopped')
        expect(getTimelineView(session).messages.map(row => row.seq)).toEqual(numbers(1, 4))
    })

    it('keeps a late history edit visible without adding its row to the live tail', async () => {
        const { api } = await pressuredHistory()
        const updated = row(400, 'corrected')
        ingestIncomingMessages(session, [updated])
        expect(getTimelineView(session).messages.find(m => m.seq === 400)?.content).toEqual(updated.content)
        await syncTailMessages(api, session)
        expect(getTimelineView(session).messages.find(m => m.seq === 400)?.content).toEqual(updated.content)
        expect(ids()).not.toContain(400)
    })

    it('an explicit jump cancels a slow fill without losing a concurrent tail update', async () => {
        const { api, getMessages, server } = await pressuredHistory()
        getMessages.mockImplementationOnce(() => new Promise<MessagesResponse>(() => {}))
        const fill = fetchNewerMessages(api, session)
        server.head = 2004
        await syncTailMessages(api, session)
        expect(getMessages.mock.calls[0]?.[2]?.aborted).toBe(false)
        setMessageViewMode(session, 'tail')
        expect(getMessages.mock.calls[0]?.[2]?.aborted).toBe(true)
        expect(await fill).toEqual({ kind: 'stopped', reason: 'invalidated' })
        expect(getTimelineView(session).messages.at(-1)?.seq).toBe(2004)
    })
})
