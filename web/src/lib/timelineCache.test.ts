import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installFakeIndexedDb } from './offlineCache.testHelper'
import {
    OFFLINE_CACHE_DB_NAME, OFFLINE_WINDOWS_STORE, clearOfflineScope, deleteOfflineWindow,
    listOfflineWindows, onOfflineScopeInvalidated, readOfflineWindow, resetOfflineCacheForTests,
    setActiveOfflineCacheScope, setOfflineCacheLimitsForTests,
    writeOfflineMeta, writeOfflineWindow
} from './offlineCache'
import { committed, hasTimelineVersion, listTimeline, readTimeline, TIMELINE_DB_NAME, warmScope, writeTimeline } from './timelineCache'

const scope = 'https://hub.test::one'
const other = 'https://hub.test::two'
const message = (id: string) => ({ id, rowHash: 'unchanged', content: { text: id }, seq: 1 })
const windowOf = (...ids: string[]) => ({
    messages: ids.map(message),
    epoch: 3,
    newestPositionAt: 105,
    newestPositionSeq: 5,
    verifiedThrough: { at: 100, seq: 1 },
    hasMore: true
})

describe('segmented timeline cache', () => {
    let idb: ReturnType<typeof installFakeIndexedDb>
    const table = (store: string, db = TIMELINE_DB_NAME) => idb.databases.get(db)!.stores.get(store)!.data
    async function addLegacy(sessionId: string) {
        await writeOfflineMeta(scope, 'sessions', [])
        const pk = `${scope}::${sessionId}`
        const payload = windowOf('legacy')
        table(OFFLINE_WINDOWS_STORE, OFFLINE_CACHE_DB_NAME).set(pk, {
            pk, scope, sessionId, payload, bytes: 500, lruAt: 1
        })
        return payload
    }
    beforeEach(() => {
        resetOfflineCacheForTests()
        idb = installFakeIndexedDb()
    })
    afterEach(() => {
        resetOfflineCacheForTests()
        idb.restore()
        vi.restoreAllMocks()
    })

    it('does not write an entire window on prepend, local change, cold cloned snapshot or read', async () => {
        const payload = windowOf(...Array.from({ length: 200 }, (_, i) => `m${i}`))
        expect(await writeOfflineWindow(scope, 's', payload)).toBe(true)
        expect(idb.databases.has(OFFLINE_CACHE_DB_NAME)).toBe(false)
        const rows = table('messages')
        expect(rows.size).toBe(200)
        const puts = vi.spyOn(rows, 'set')
        const updates = { ...payload, messages: [message('prior'), ...payload.messages] }
        expect(await writeOfflineWindow(scope, 's', updates)).toBe(true)
        expect(puts).toHaveBeenCalledTimes(1)
        resetOfflineCacheForTests()
        const fresh = structuredClone(updates)
        fresh.messages[7] = { ...fresh.messages[7]!, content: { text: 'completed' } }
        expect(await writeOfflineWindow(scope, 's', fresh)).toBe(true)
        expect(await readOfflineWindow(scope, 's')).toEqual(fresh)
        expect(puts).toHaveBeenCalledTimes(2)
        expect([...table('windows').values()][0].fields).not.toHaveProperty('messages')
        expect([...table('inventory').values()][0]).not.toHaveProperty('fields')
    })

    it('does not turn a missing body into a partial snapshot with an advanced cursor', async () => {
        await writeOfflineWindow(scope, 's', windowOf('a', 'b'))
        const rows = table('messages')
        rows.delete([...rows.keys()][0]!)
        expect(await readOfflineWindow(scope, 's')).toBeNull()
    })

    it('preserves repeated and provisional ids and removes only unreachable bodies', async () => {
        const original = { messages: [{ id: 'x', text: '1' }, { id: 'x', text: '2' }, { text: 'pending' }, { id: '2' }] }
        expect(await writeOfflineWindow(scope, 's', original)).toBe(true)
        expect(await readOfflineWindow(scope, 's')).toEqual(original)
        const next = { messages: original.messages.slice(1, 2) }
        expect(await writeOfflineWindow(scope, 's', next)).toBe(true)
        expect(await readOfflineWindow(scope, 's')).toEqual(next)
        expect(table('messages').size).toBe(1)
        await deleteOfflineWindow(scope, 's')
        expect(table('messages').size).toBe(0)
    })

    it('seeds only the requested legacy key, keeps v1 unchanged and rejects stale seed attempts', async () => {
        const legacy = await addLegacy('s')
        await addLegacy('unopened')
        expect(await readOfflineWindow(scope, 's')).toEqual(legacy)
        expect(table('messages').size).toBe(1)
        expect(idb.databases.get(OFFLINE_CACHE_DB_NAME)?.version).toBe(1)
        expect(await writeOfflineWindow(scope, 's', windowOf('fresh'))).toBe(true)
        expect(await writeOfflineWindow(scope, 's', legacy, 500, { seedOnly: true })).toBe(false)
        expect(await readOfflineWindow(scope, 's')).toEqual(windowOf('fresh'))
        await deleteOfflineWindow(scope, 's')
        expect(await readOfflineWindow(scope, 's')).toBeNull()
        expect(await writeOfflineWindow(scope, 's', legacy, 500, { seedOnly: true })).toBe(false)
        expect(table(OFFLINE_WINDOWS_STORE, OFFLINE_CACHE_DB_NAME).size).toBe(1)
        await clearOfflineScope(scope)
        expect(table(OFFLINE_WINDOWS_STORE, OFFLINE_CACHE_DB_NAME).size).toBe(0)
        expect(await writeOfflineWindow(scope, 'unopened', legacy, 500, { seedOnly: true })).toBe(false)
        expect(await writeOfflineWindow(scope, 's', windowOf('new login'))).toBe(true)
    })

    it('isolates namespaces, even when the old delimiter would alias session keys', async () => {
        const nested = `${scope}::nested`
        await writeOfflineWindow(scope, 'nested::s', windowOf('a'))
        await writeOfflineWindow(nested, 's', windowOf('b'))
        await writeOfflineWindow(other, 's', windowOf('c'))
        expect(await readOfflineWindow(scope, 'nested::s')).toEqual(windowOf('a'))
        await clearOfflineScope(scope)
        expect(await listOfflineWindows(scope)).toEqual([])
        expect(await readOfflineWindow(nested, 's')).toEqual(windowOf('b'))
        expect(await readOfflineWindow(other, 's')).toEqual(windowOf('c'))
        expect(table('messages').size).toBe(2)
    })

    it('does not revive evicted legacy seeds, leak their rows, or reject a subsequent fresh window', async () => {
        setOfflineCacheLimitsForTests({ maxWindowsPerScope: 1, maxTotalWindowBytes: 600 })
        const legacy = await addLegacy('old')
        expect(await readOfflineWindow(scope, 'old')).toEqual(legacy)
        expect(await writeOfflineWindow(scope, 'new', windowOf('new'), 500)).toBe(true)
        expect(await readOfflineWindow(scope, 'old')).toBeNull()
        expect(table('messages').size).toBe(1)
        expect(await writeOfflineWindow(scope, 'old', windowOf('fresh'), 500)).toBe(true)
        expect(await writeOfflineWindow(scope, 'old', windowOf('too big'), 601)).toBe(false)
        expect(await readOfflineWindow(scope, 'old')).toEqual(windowOf('fresh'))
    })

    it('rejects a stale epoch after reload and a previously observed revision superseded in another tab', async () => {
        const cached = windowOf('a')
        await writeOfflineWindow(scope, 's', cached)
        resetOfflineCacheForTests()
        expect(await writeOfflineWindow(scope, 's', { ...cached, epoch: 2 })).toBe(false)
        expect(await readOfflineWindow(scope, 's')).toEqual(cached)
        const manifest = [...table('windows').values()][0]
        manifest.revision = 'newer-tab'
        expect(await writeOfflineWindow(scope, 's', windowOf('b'))).toBe(false)
        expect(await readOfflineWindow(scope, 's')).toEqual(cached)
        expect(await writeOfflineWindow(scope, 's', windowOf('b'))).toBe(true)
    })

    it('can resume after a stale tab verifies a strictly newer head, including same-time ties', async () => {
        await writeOfflineWindow(scope, 's', windowOf('a'))
        const manifest = [...table('windows').values()][0]
        manifest.revision = 'newer-tab'
        expect(await writeOfflineWindow(scope, 's', windowOf('stale'))).toBe(false)
        const fresh = { ...windowOf('fresh'), newestPositionSeq: 6 }
        expect(await writeOfflineWindow(scope, 's', fresh)).toBe(true)
        expect(await writeOfflineWindow(scope, 's', windowOf('stale'))).toBe(false)
        expect(await readOfflineWindow(scope, 's')).toEqual(fresh)
    })

    it('synchronously invalidates memory only on a logical scope change or active logout', async () => {
        const listener = vi.fn()
        setActiveOfflineCacheScope(scope)
        const stop = onOfflineScopeInvalidated(listener)
        try {
            setActiveOfflineCacheScope(scope)
            await clearOfflineScope(other)
            expect(listener).not.toHaveBeenCalled()
            setActiveOfflineCacheScope(other)
            expect(listener).toHaveBeenCalledTimes(1)
            const clearing = clearOfflineScope(other)
            expect(listener).toHaveBeenCalledTimes(2)
            await clearing
        } finally { stop() }
        setActiveOfflineCacheScope(scope)
        expect(listener).toHaveBeenCalledTimes(2)
    })

    it('blocks a stale writer after a second tab clears this scope', async () => {
        await writeOfflineWindow(scope, 's', windowOf('a'))
        const pk = JSON.stringify([scope])
        table('windows').set(pk, { pk, revision: 'new-login' })
        expect(await writeOfflineWindow(scope, 's', windowOf('b'))).toBe(false)
        expect(await readOfflineWindow(scope, 's')).toBeNull()
        expect(await listOfflineWindows(scope)).toEqual([])
        expect(await writeOfflineWindow(other, 's', windowOf('b'))).toBe(true)
        setActiveOfflineCacheScope(other)
        setActiveOfflineCacheScope(scope)
        expect(await writeOfflineWindow(scope, 's', windowOf('new login'))).toBe(true)
    })

    it('checks preview metadata without reading bodies or writing LRU entries', async () => {
        const warm = warmScope(scope)
        const payload = { ...windowOf('a'), version: 'v1' }
        const limits = { perScope: 3, perWindowBytes: 600, totalBytes: 600 }
        expect(await writeTimeline(warm, 's', payload, 500, 1, limits, false, true)).toBe(true)
        const scan = vi.spyOn(table('messages'), 'values')
        const writes = vi.spyOn(table('inventory'), 'set')
        expect(await hasTimelineVersion(warm, 's', 'v1')).toBe(true)
        expect(await hasTimelineVersion(warm, 's', 'v2')).toBe(false)
        expect(await hasTimelineVersion(warmScope(other), 's', 'v1')).toBe(false)
        expect(scan).not.toHaveBeenCalled()
        expect(writes).not.toHaveBeenCalled()
        await deleteOfflineWindow(scope, 's')
        expect(await hasTimelineVersion(warm, 's', 'v1')).toBe(false)
    })

    it('isolates warm LRU pressure and clears both projections on logout', async () => {
        const warm = warmScope(scope)
        const limits = { perScope: 3, perWindowBytes: 600, totalBytes: 600 }
        const put = (s: string, id: string, t: number) => writeTimeline(
            s, id, windowOf(id), 500, t, limits, false, true
        )
        expect(await writeOfflineWindow(scope, 'active', windowOf('current'), 500)).toBe(true)
        expect(await put(warm, 'A', 1)).toBe(true)
        expect(await put(warmScope(other), 'B', 2)).toBe(true)
        expect(await put(warm, 'C', 3)).toBe(true)
        expect((await listTimeline(warm)).map(e => e.sessionId)).toEqual(['C'])
        expect(await readOfflineWindow(scope, 'active')).toEqual(windowOf('current'))
        expect(await readTimeline(warmScope(other), 'B', 4)).toMatchObject({ kind: 'hit' })
        await clearOfflineScope(scope)
        expect(await listOfflineWindows(scope)).toEqual([])
        expect(await listTimeline(warm)).toEqual([])
        expect(await readTimeline(warmScope(other), 'B', 5)).toMatchObject({ kind: 'hit' })
        expect(table('messages').size).toBe(1)
    })

    it('removes a deleted session from both the active and warm scope', async () => {
        const warm = warmScope(scope)
        const limits = { perScope: 3, perWindowBytes: 600, totalBytes: 600 }
        await writeTimeline(warm, 'same', windowOf('warm'), 500, 1, limits, false, true)
        await writeOfflineWindow(scope, 'same', windowOf('active'))
        await deleteOfflineWindow(scope, 'same')
        expect(await readOfflineWindow(scope, 'same')).toBeNull()
        expect(await readTimeline(warm, 'same', 2)).toEqual({ kind: 'retired' })
        expect(table('messages').size).toBe(0)
    })

    it('allows foreground writes to reclaim the shared budget from older warm seeds', async () => {
        const warm = warmScope(scope)
        const limits = { perScope: 3, perWindowBytes: 600, totalBytes: 600 }
        expect(await writeTimeline(warm, 'A', windowOf('A'), 500, 1, limits, false, true)).toBe(true)
        expect(await writeTimeline(scope, 'B', windowOf('B'), 500, 2, limits, false)).toBe(true)
        expect(await listTimeline(warm)).toEqual([])
        expect(await readOfflineWindow(scope, 'B')).toEqual(windowOf('B'))
    })

    it('only reports success after commit and consumes aborts even when requests succeeded', async () => {
        const tx = { abort: vi.fn(), error: new DOMException('out of space', 'QuotaExceededError') } as unknown as IDBTransaction
        const pending = committed(tx, async () => true)
        tx.onabort?.call(tx, new Event('abort'))
        await expect(pending).rejects.toBe(tx.error)
    })

    it('gracefully recovers from a temporarily blocked database open', async () => {
        vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => { throw new DOMException('blocked', 'SecurityError') })
        expect(await writeOfflineWindow(scope, 's', windowOf('a'))).toBe(false)
        expect(await writeOfflineWindow(scope, 's', windowOf('a'))).toBe(true)
    })
})
