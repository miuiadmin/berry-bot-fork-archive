import { useEffect, useRef } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { MAX_WARM_PAGES, type ApiClient } from '@/api/client'
import type { SessionSummary, SessionsResponse } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'
import { useNetworkProfile } from '@/lib/networkProfile'
import { electSessionWarmup, isSessionWarmupHeld, recentSessionTaps, sessionWarmVersion, WARM_BUDGET } from '@/lib/sessionPageWarmup'
import { INITIAL_PAGE_SIZE } from '@/lib/windowStoreBridge'
import { estimateStructuredBytes, getActiveOfflineCacheScope, isIndexedDbAvailable } from '@/lib/offlineCache'
import { listTimeline, warmScope } from '@/lib/timelineCache'
import { hasWarmSessionPage, saveWarmSessionPage } from '@/lib/warmSessionCache'
import { readSessionWithLiveUpdates } from '@/lib/sessionDetailRead'
import { SESSION_DETAIL_STALE_TIME_MS } from './useSession'

export const EAGER_PREFETCH_TOP_N = 5
const PREFETCH_STAGGER_MS = 200
const PAGE_COOLDOWN_MS = 10_000
export const MAX_PREFETCH_IN_FLIGHT = 2
export const SLOW_MAX_PREFETCH_IN_FLIGHT = 1
export const PREFETCH_FAILURE_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000] as const
const PREFETCH_SLOT_TIMEOUT_MS = 20_000

export function prefetchBackoffMs(failureCount: number): number {
    const index = Math.min(Math.max(failureCount, 1), PREFETCH_FAILURE_BACKOFF_MS.length) - 1
    return PREFETCH_FAILURE_BACKOFF_MS[index]
}

type Job = { id: string; kind: 'page' | 'detail'; version: string; active: boolean }
type Plan = { jobs: Job[]; versions: Map<string, string>; slots: number; sseConnected: boolean }

function makePlan(sessions: SessionSummary[], baseline: boolean, selected: string | null, recent: string[]): Pick<Plan, 'jobs' | 'versions'> {
    const candidates = sessions.filter(s => s.id !== selected && s.metadata?.lifecycleState !== 'archived')
    const byId = new Map(candidates.map(s => [s.id, s]))
    const ordered = new Set<string>(recent.filter(id => byId.has(id)))
    for (const s of candidates) if (s.globalPinned || s.pinned) ordered.add(s.id)
    for (const s of candidates) ordered.add(s.id)
    const versions = new Map<string, string>()
    const jobs: Job[] = []
    for (const id of ordered) {
        const s = byId.get(id)!
        const version = sessionWarmVersion(s)
        versions.set(id, version)
        jobs.push({ id, kind: 'page', version, active: s.active })
        if (versions.size >= (baseline ? MAX_WARM_PAGES : EAGER_PREFETCH_TOP_N)) break
    }
    // Preserve the inexpensive detail warmup for a few additional online
    // sessions. A Hub with many idle CLIs should not prefetch all their tails.
    const details = new Set(versions.keys())
    if (!baseline) {
        for (const s of candidates) {
            if (s.active) details.add(s.id)
            if (details.size >= 2 * EAGER_PREFETCH_TOP_N) break
        }
    }
    for (const id of details) {
        const s = byId.get(id)!
        jobs.push({ id, kind: 'detail', version: sessionWarmVersion(s), active: s.active })
    }
    return { jobs, versions }
}

function needsDetail(client: QueryClient, job: Job, sseConnected: boolean): boolean {
    const query = client.getQueryCache().find({ queryKey: queryKeys.session(job.id), exact: true })
    if (!query) return true
    if (query.getObserversCount() || query.state.fetchStatus !== 'idle') return false
    if (query.state.data === undefined) return true
    if (sseConnected && job.active) return false
    return query.state.isInvalidated || !query.state.dataUpdatedAt || Date.now() - query.state.dataUpdatedAt >= SESSION_DETAIL_STALE_TIME_MS
}

// Mirror the admission limits of the transport and warmSessionCache. Once
// the preferred prefix leaves less than one admissible page, stop expanding:
// otherwise a 50-session sweep can evict its own first pages on every reload.
const { totalBytes: WARM_BYTE_LIMIT, perWindowBytes: WARM_PAGE_LIMIT } = WARM_BUDGET

function fitsWarmPrefix(versions: ReadonlyMap<string, string>, sizes: ReadonlyMap<string, number>, id: string): boolean {
    let used = 0
    for (const key of versions.keys()) {
        if (key === id) return used + WARM_PAGE_LIMIT <= WARM_BYTE_LIMIT
        used += sizes.get(key) ?? 0
    }
    return false
}

// One scheduler for both kinds of work; one speculative message request at
// most. The latest plan replaces pending demand, never a foreground request.
function createScheduler(api: ApiClient, client: QueryClient, scope: string | null) {
    let plan: Plan = { jobs: [], versions: new Map(), slots: 0, sseConnected: false }
    let detailTargets = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    let leader = false
    const lifetime = new AbortController()
    let failures = 0
    let pausedUntil = 0
    let nextSlotAt = 0
    const pending = new Map<string, AbortController>()
    // The dispatch ledger outlives the transport TTL. Expiry alone is never
    // demand to download the same bytes again, including after list reorders.
    const attempted = new Map<string, { version: string; at: number }>()
    const currentScope = () => (api.getReadStateScope?.() ?? null) === scope
    const schedule = (delay = 0) => {
        if (!leader || stopped || timer !== undefined || !plan.jobs.length || !plan.slots) return
        timer = setTimeout(pump, Math.max(delay, pausedUntil - Date.now(), nextSlotAt - Date.now()))
    }
    let inventoryScope: string | undefined
    const sizes = new Map<string, number>()
    const run = async (job: Job, signal: AbortSignal) => {
        if (job.kind === 'page') {
            const diskScope = getActiveOfflineCacheScope()
            const valid = () => !stopped && leader && !signal.aborted && currentScope()
                && diskScope === getActiveOfflineCacheScope() && plan.versions.get(job.id) === job.version
            if (plan.versions.size * WARM_PAGE_LIMIT > WARM_BYTE_LIMIT && inventoryScope !== diskScope) {
                const inventory = isIndexedDbAvailable() ? await listTimeline(warmScope(diskScope)) : []
                if (!valid()) return
                inventoryScope = diskScope
                sizes.clear()
                for (const entry of inventory) sizes.set(entry.sessionId, entry.bytes)
            }
            if (!fitsWarmPrefix(plan.versions, sizes, job.id)) {
                // A future plan may promote this chat to first place.
                attempted.delete(job.id)
                return
            }
            if (await hasWarmSessionPage(diskScope, job.id, job.version).catch(() => false)) return
            if (!valid()) return
            if (isSessionWarmupHeld(api) || client.isMutating() || document.visibilityState === 'hidden' || navigator.onLine === false) {
                // A click while IndexedDB was answering wins the network slot.
                attempted.delete(job.id)
                plan.jobs.unshift(job)
                return
            }
            const stillRelevant = () => {
                const list = client.getQueryData<SessionsResponse>(queryKeys.sessions)
                if (!list) return true
                const row = list.sessions.find(s => s.id === job.id)
                return !!row && row.metadata?.lifecycleState !== 'archived' && sessionWarmVersion(row) === job.version
            }
            if (!stillRelevant()) return
            const page = await api.warmMessages(job.id, { limit: INITIAL_PAGE_SIZE }, job.version, signal, stillRelevant)
            if (page && valid() && stillRelevant()) {
                sizes.set(job.id, estimateStructuredBytes(page, WARM_PAGE_LIMIT + 1))
                await saveWarmSessionPage(diskScope, job.id, job.version, page).catch(() => {})
            }
            return
        }
        // A late background detail must not replace a foreground read, SSE
        // patch or a row now owned by a mounted session page.
        const key = queryKeys.session(job.id)
        const before = client.getQueryState(key)
        const result = await readSessionWithLiveUpdates(client, job.id, () => api.getSession(job.id, { signal }))
        if (!signal.aborted && !stopped && currentScope() && client.getQueryState(key) === before
            && needsDetail(client, job, plan.sseConnected)) {
            client.setQueryData(key, result)
        }
    }
    function pump() {
        timer = undefined
        if (stopped || !plan.slots || !plan.jobs.length || pending.size >= plan.slots || !currentScope()) return
        if (document.visibilityState === 'hidden' || navigator.onLine === false) return
        const now = Date.now()
        if (now < pausedUntil || now < nextSlotAt) { schedule(); return }
        if (isSessionWarmupHeld(api) || client.isMutating()) { schedule(PREFETCH_STAGGER_MS); return }
        let earliest = Infinity
        const index = plan.jobs.findIndex(job => {
            if (pending.has(job.id)) return false
            if (job.kind === 'detail') return needsDetail(client, job, plan.sseConnected)
            if (!api.warmMessages || pending.size > 0) return false
            const last = attempted.get(job.id)
            if (last?.version === job.version) return false
            if (sizes.size && !fitsWarmPrefix(plan.versions, sizes, job.id)) return false
            if (last && now < last.at + PAGE_COOLDOWN_MS) {
                earliest = Math.min(earliest, last.at + PAGE_COOLDOWN_MS)
                return false
            }
            return true
        })
        if (index < 0) {
            if (Number.isFinite(earliest)) schedule(earliest - now)
            return
        }
        const job = plan.jobs.splice(index, 1)[0]!
        if (job.kind === 'page') {
            attempted.delete(job.id)
            attempted.set(job.id, { version: job.version, at: now })
            if (attempted.size > MAX_WARM_PAGES * 4) {
                const oldest = attempted.keys().next().value!
                attempted.delete(oldest)
                sizes.delete(oldest)
            }
        }
        const controller = new AbortController()
        pending.set(job.id, controller)
        nextSlotAt = now + PREFETCH_STAGGER_MS
        const done = (failed: boolean) => {
            if (pending.get(job.id) !== controller) return
            pending.delete(job.id)
            clearTimeout(watchdog)
            if (failed) {
                // Only successes suppress work across unchanged summaries.
                // A later plan can retry this page after the existing backoff.
                if (job.kind === 'page') attempted.delete(job.id)
                pausedUntil = Date.now() + prefetchBackoffMs(++failures)
            } else {
                failures = 0
                pausedUntil = 0
            }
            schedule(PREFETCH_STAGGER_MS)
        }
        const watchdog = setTimeout(() => {
            controller.abort(new DOMException('Prefetch timed out', 'TimeoutError'))
            done(true)
        }, PREFETCH_SLOT_TIMEOUT_MS)
        controller.signal.addEventListener('abort', () => clearTimeout(watchdog), { once: true })
        void run(job, controller.signal).then(() => done(false), () => done(true))
        schedule()
    }
    const resume = () => schedule()
    electSessionWarmup(scope, lifetime.signal, elected => {
        leader = elected
        if (leader) {
            schedule()
        } else {
            clearTimeout(timer)
            timer = undefined
            for (const controller of pending.values()) controller.abort()
            pending.clear()
            inventoryScope = undefined
            sizes.clear()
        }
    })
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('online', resume)
    return {
        update(next: Plan) {
            const targetKey = JSON.stringify(next.jobs.filter(job => job.kind === 'detail').map(job => job.id).sort())
            if (detailTargets === targetKey && next.sseConnected === plan.sseConnected) {
                const queuedDetails = new Set(plan.jobs.filter(job => job.kind === 'detail').map(job => job.id))
                next.jobs = next.jobs.filter(job => job.kind === 'page' || queuedDetails.has(job.id))
            }
            detailTargets = targetKey
            next.jobs = next.jobs.filter(job => job.kind === 'page' || needsDetail(client, job, next.sseConnected))
            plan = next
            api.reconcileWarmMessages?.(plan.versions)
            schedule()
        },
        stop() {
            stopped = true
            lifetime.abort()
            clearTimeout(timer)
            document.removeEventListener('visibilitychange', resume)
            window.removeEventListener('online', resume)
            for (const controller of pending.values()) controller.abort()
            pending.clear()
            api.reconcileWarmMessages?.(new Map())
        }
    }
}

export function useEagerSessionPrefetch(
    api: ApiClient | null,
    sessions: SessionSummary[],
    eager: boolean,
    baseline: boolean = false,
    sseConnected: boolean = false,
    selectedSessionId: string | null = null
): void {
    const client = useQueryClient()
    const profile = useNetworkProfile()
    const scope = api?.getReadStateScope?.() ?? null
    const scheduler = useRef<ReturnType<typeof createScheduler> | null>(null)
    const enabled = (baseline || eager) && profile !== 'save-data'
    useEffect(() => {
        if (!api || !enabled) return
        const current = createScheduler(api, client, scope)
        scheduler.current = current
        return () => {
            current.stop()
            scheduler.current = null
        }
    }, [api, client, scope, enabled])
    useEffect(() => {
        if (!api || !scheduler.current) return
        scheduler.current.update({
            ...makePlan(sessions, baseline, selectedSessionId, recentSessionTaps(api, scope)),
            slots: profile === 'slow' ? SLOW_MAX_PREFETCH_IN_FLIGHT : MAX_PREFETCH_IN_FLIGHT,
            sseConnected
        })
    }, [api, client, scope, enabled, sessions, baseline, selectedSessionId, profile, sseConnected])
}
