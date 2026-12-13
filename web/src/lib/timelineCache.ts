import { replaceEqualDeep } from '@tanstack/react-query'
import { randomId } from './randomId'

// Do not upgrade hapi-offline-cache: a PWA still running that version must
// be able to open its own database at version 1 after a rollback.
export const TIMELINE_DB_NAME = 'hapi-timeline-cache'
const WINDOWS = 'windows'
const ROWS = 'messages'
const LRU = 'inventory'
const STORES = [WINDOWS, ROWS, LRU]

export type TimelineBudget = { perScope: number; perWindowBytes: number; totalBytes: number }
export type TimelineEntry = { sessionId: string; bytes: number; lruAt: number }
type Entry = TimelineEntry & { scope: string; pk: string }
type Body = { pk: string; owner: string; value: unknown }
type Manifest = {
    pk: string
    scope: string
    revision: string
    // Preserve the producer's exact order and cursor metadata. In particular,
    // never infer continuity from the largest seq in a collection of rows.
    order: string[] | null
    fields: unknown
}
type Fence = { pk: string; revision: string }
export type TimelineRead<T> = { kind: 'hit'; value: T } | { kind: 'miss' | 'unavailable' | 'retired' }

export const warmScope = (scope: string): string => JSON.stringify(['warm', scope])

const ownerKey = (scope: string, session: string) => JSON.stringify([scope, session])
const fenceKey = (scope: string) => JSON.stringify([scope])
const bodyKey = (owner: string, key: string) => JSON.stringify([owner, key])
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

let connection: Promise<IDBDatabase | null> | null = null
// These are observations, not locks. Check them against the persisted versions
// *inside* every readwrite transaction, including after another tab commits.
const seen = new Map<string, string>()
const fences = new Map<string, string>()
let references = new WeakMap<object, { revision: string; key: string }>()

function openTimeline(): Promise<IDBDatabase | null> {
    if (connection) return connection
    const pending = new Promise<IDBDatabase | null>((resolve) => {
        let abandoned = false
        const failed = () => { abandoned = true; resolve(null) }
        try {
            const request = indexedDB.open(TIMELINE_DB_NAME, 1)
            request.onupgradeneeded = () => {
                const db = request.result
                db.createObjectStore(WINDOWS, { keyPath: 'pk' })
                db.createObjectStore(ROWS, { keyPath: 'pk' }).createIndex('by_owner', 'owner')
                db.createObjectStore(LRU, { keyPath: 'pk' }).createIndex('by_scope', 'scope')
            }
            request.onerror = request.onblocked = failed
            request.onsuccess = () => {
                const db = request.result
                if (abandoned) { db.close(); return }
                db.onversionchange = db.onclose = () => {
                    db.close()
                    if (connection === pending) connection = null
                }
                resolve(db)
            }
        } catch { failed() }
    })
    connection = pending
    void pending.then(db => { if (!db && connection === pending) connection = null })
    return pending
}

export const idbRequest = <T>(r: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
})

// A successful request is not a successful commit (e.g. quota exceeded at
// commit). Consume both rejection paths and abort on synchronous clone errors.
export async function committed<T>(tx: IDBTransaction, run: (tx: IDBTransaction) => Promise<T>): Promise<T> {
    const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
    })
    try {
        const [value] = await Promise.all([run(tx), done])
        return value
    } catch (error) {
        try { tx.abort() } catch { /* already aborted */ }
        throw error
    }
}

async function transaction<T>(run: (tx: IDBTransaction) => Promise<T>, fallback: T): Promise<T> {
    try {
        const db = await openTimeline()
        if (db) return await committed(db.transaction(STORES, 'readwrite'), run)
    } catch { /* unavailable, aborted, corrupt, or quota exhausted: retain memory state */ }
    return fallback
}

function split(payload: unknown) {
    if (!record(payload) || !Array.isArray(payload.messages)) {
        return { fields: payload, order: null, messages: [] as unknown[] }
    }
    const { messages, ...fields } = payload
    const used = new Map<string, number>()
    const order = messages.map((message: unknown, index: number) => {
        const id = record(message) && typeof message.id === 'string' ? message.id : index
        const key = JSON.stringify(id)
        const occurrence = used.get(key) ?? 0
        used.set(key, occurrence + 1)
        return occurrence ? `${key}:${occurrence}` : key
    })
    return { fields, order, messages: messages as unknown[] }
}

// The existing store uses immutable row objects. A new object (even with
// identical rowHash/seq) must be checked for local status or preview changes.
function remember(pk: string, revision: string, messages: unknown[], order: string[] | null) {
    seen.set(pk, revision)
    order?.forEach((key, i) => {
        const row = messages[i]
        if (record(row)) references.set(row, { revision, key })
    })
}

function remove(tx: IDBTransaction, pk: string, manifest: Manifest | undefined) {
    const rows = tx.objectStore(ROWS)
    for (const key of manifest?.order ?? []) rows.delete(bodyKey(pk, key))
    tx.objectStore(WINDOWS).delete(pk)
    tx.objectStore(LRU).delete(pk)
}

// Tombstones keep an old v1 window from being re-imported after eviction or
// deletion. A scope clear drops even those keys, replacing them with one fence.
function retire(tx: IDBTransaction, entry: Pick<Entry, 'pk' | 'scope'>, manifest?: Manifest) {
    remove(tx, entry.pk, manifest)
    tx.objectStore(WINDOWS).put({ pk: entry.pk, scope: entry.scope, revision: randomId(), retired: true })
}

type Stored = Manifest & { retired?: boolean }
async function current(tx: IDBTransaction, scope: string, pk: string) {
    const store = tx.objectStore(WINDOWS)
    const [fence, previous] = await Promise.all([
        idbRequest<Fence | undefined>(store.get(fenceKey(scope))),
        idbRequest<Stored | undefined>(store.get(pk))
    ])
    return { previous, revoked: isRevoked(scope, fence), generation: fence?.revision }
}

function isRevoked(scope: string, fence: Fence | undefined): boolean {
    const generation = fence?.revision ?? ''
    if (!fences.has(scope)) fences.set(scope, generation)
    return fences.get(scope) !== generation
}

// Probing fifty unchanged seeds must not clone every body or promote all
// of them in the LRU. The manifest was committed atomically with its rows.
export async function hasTimelineVersion(scope: string, sessionId: string, version: string): Promise<boolean> {
    try {
        const db = await openTimeline()
        if (!db) return false
        const owner = ownerKey(scope, sessionId)
        return await committed(db.transaction(WINDOWS, 'readonly'), async tx => {
            const { revoked, previous } = await current(tx, scope, owner)
            if (revoked) return false
            seen.set(owner, previous?.revision ?? '')
            return !!previous && !previous.retired && previous.scope === scope && Array.isArray(previous.order)
                && record(previous.fields) && previous.fields.version === version
        })
    } catch { return false }
}

export async function readTimeline<T>(scope: string, sessionId: string, lruAt: number): Promise<TimelineRead<T>> {
    const owner = ownerKey(scope, sessionId)
    return transaction<TimelineRead<T>>(async tx => {
        const { previous, generation, revoked } = await current(tx, scope, owner)
        if (revoked) return { kind: 'retired' }
        // A miss is also a revision: another tab can populate the window
        // while this tab is waiting for its first network page.
        if (!previous || previous.retired) {
            seen.set(owner, previous?.revision ?? '')
            return { kind: previous || generation ? 'retired' : 'miss' }
        }
        if (previous.scope !== scope) return { kind: 'unavailable' }
        const entry = await idbRequest<Entry | undefined>(tx.objectStore(LRU).get(owner))
        if (!entry || entry.scope !== scope || entry.sessionId !== sessionId) return { kind: 'unavailable' }
        let value = previous.fields
        const messages: unknown[] = []
        if (previous.order) {
            const index = tx.objectStore(ROWS).index('by_owner')
            const bodies = await idbRequest<Body[]>(index.getAll(IDBKeyRange.bound(owner, owner)))
            const byKey = new Map(bodies.map(body => [body.pk, body]))
            for (const key of previous.order) {
                const body = byKey.get(bodyKey(owner, key))
                if (!body || body.owner !== owner) return { kind: 'unavailable' }
                messages.push(body.value)
            }
            value = { ...previous.fields as object, messages }
        }
        tx.objectStore(LRU).put({ ...entry, lruAt })
        seen.set(owner, previous.revision)
        return { kind: 'hit', value: value as T }
    }, { kind: 'unavailable' })
}

function compareProgress(before: unknown, after: unknown): number {
    if (!record(before) || !record(after)) return 0
    if (typeof before.epoch !== 'number' || typeof after.epoch !== 'number') return 0
    if (before.epoch !== after.epoch) return after.epoch - before.epoch
    if (typeof before.newestPositionAt !== 'number' || typeof after.newestPositionAt !== 'number'
        || typeof before.newestPositionSeq !== 'number' || typeof after.newestPositionSeq !== 'number') return 0
    return (after.newestPositionAt - before.newestPositionAt) || (after.newestPositionSeq - before.newestPositionSeq)
}

export async function writeTimeline(scope: string, sessionId: string, payload: unknown, bytes: number,
    lruAt: number, budget: TimelineBudget, seedOnly: boolean, isolatedBudget = false): Promise<boolean> {
    if (!Number.isFinite(bytes) || bytes < 0 || bytes > Math.min(budget.perWindowBytes, budget.totalBytes) || budget.perScope < 1) return false
    const pk = ownerKey(scope, sessionId)
    const revision = randomId()
    const { fields, order, messages } = split(payload)
    const victims = new Set<Entry>()
    const ok = await transaction(async tx => {
        const { previous, revoked, generation } = await current(tx, scope, pk)
        if (revoked || (seedOnly && (previous || generation))) return false
        if (previous) {
            const progress = compareProgress(previous.fields, fields)
            if (progress < 0) return false
            // A stale tab may recover by re-reading this manifest or by
            // receiving a strictly newer authoritative position/epoch.
            if (seen.has(pk) && previous.revision !== seen.get(pk) && !(progress > 0)) return false
        }
        const rows = tx.objectStore(ROWS)
        const old = new Set(previous?.order ?? [])
        const compare: Body[] = []
        order?.forEach((key, index) => {
            const value = messages[index]
            const exists = old.delete(key)
            const known = record(value) ? references.get(value) : undefined
            if (exists && known?.key === key && known.revision === previous?.revision) return
            const row = { pk: bodyKey(pk, key), owner: pk, value }
            if (exists) compare.push(row)
            else rows.put(row)
        })
        for (const key of old) rows.delete(bodyKey(pk, key))
        const windows = tx.objectStore(WINDOWS)
        windows.put({ pk, scope, revision, fields, order })
        const inventory = tx.objectStore(LRU)
        inventory.put({ pk, scope, sessionId, bytes, lruAt })
        // Only compact inventory entries are scanned. No other session's
        // message bodies are read, including when evicting it.
        // Warmers pay for their own scope and may never evict foreground
        // data. Foreground writes still enforce the shared total budget.
        const candidates = isolatedBudget
            ? inventory.index('by_scope').getAll(IDBKeyRange.bound(scope, scope))
            : inventory.getAll()
        // Attach every asynchronous read to the transaction's failure path.
        // In particular, synchronous clone errors above cannot leave a pending
        // body comparison rejecting unobserved after the transaction aborts.
        const checks = compare.map(async row => {
            const saved = await idbRequest<Body | undefined>(rows.get(row.pk))
            if (!saved || !Object.is(replaceEqualDeep(saved.value, row.value), saved.value)) rows.put(row)
        })
        const [entries] = await Promise.all([idbRequest<Entry[]>(candidates), Promise.all(checks)])
        entries.sort((a, b) => a.lruAt - b.lruAt)
        let count = entries.filter(e => e.scope === scope).length
        let total = entries.reduce((sum, e) => sum + e.bytes, 0)
        for (const entry of entries) {
            if (count <= budget.perScope) break
            if (entry.scope !== scope || entry.pk === pk) continue
            count--
            total -= entry.bytes
            victims.add(entry)
        }
        for (const entry of entries) {
            if (total <= budget.totalBytes) break
            if (entry.pk === pk || victims.has(entry)) continue
            total -= entry.bytes
            victims.add(entry)
        }
        await Promise.all([...victims].map(async victim => {
            const manifest = await idbRequest<Manifest>(windows.get(victim.pk))
            retire(tx, victim, manifest)
        }))
        return true
    }, false)
    if (ok) {
        for (const victim of victims) seen.delete(victim.pk)
        remember(pk, revision, messages, order)
    }
    return ok
}

export async function deleteTimeline(scope: string, sessionId: string): Promise<void> {
    const pk = ownerKey(scope, sessionId)
    await transaction(async tx => {
        const { previous, revoked } = await current(tx, scope, pk)
        if (!revoked) retire(tx, { pk, scope }, previous)
    }, undefined)
    seen.delete(pk)
}

export function listTimeline(scope: string): Promise<TimelineEntry[]> {
    return transaction(async tx => {
        const [fence, entries] = await Promise.all([
            idbRequest<Fence | undefined>(tx.objectStore(WINDOWS).get(fenceKey(scope))),
            idbRequest<Entry[]>(tx.objectStore(LRU).index('by_scope').getAll(IDBKeyRange.bound(scope, scope)))
        ])
        if (isRevoked(scope, fence)) return []
        return entries.filter(e => e.scope === scope).sort((a, b) => a.lruAt - b.lruAt)
            .map(({ sessionId, bytes, lruAt }) => ({ sessionId, bytes, lruAt }))
    }, [])
}

export async function clearTimeline(scope: string): Promise<void> {
    const revision = randomId()
    fences.set(scope, revision)
    await transaction(async tx => {
        const windows = tx.objectStore(WINDOWS)
        for (const m of await idbRequest<Manifest[]>(windows.getAll())) {
            if (m.scope !== scope) continue
            remove(tx, m.pk, m)
            seen.delete(m.pk)
        }
        windows.put({ pk: fenceKey(scope), revision })
    }, undefined)
}

// Only a *new* activation may forget an old tab's logout fence. Ordinary
// reads/writes from the still-open tab stay fenced until then.
export function activateTimelineScope(scope: string): void {
    fences.delete(scope)
    const prefix = `[${JSON.stringify(scope)},`
    for (const key of seen.keys()) if (key.startsWith(prefix)) seen.delete(key)
}

export function resetTimelineForTests(): void {
    if (connection) void connection.then(db => db?.close())
    connection = null
    references = new WeakMap()
    seen.clear()
    fences.clear()
}
