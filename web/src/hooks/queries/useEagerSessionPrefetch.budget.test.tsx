import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { PropsWithChildren } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { useEagerSessionPrefetch } from './useEagerSessionPrefetch'
import type { ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { installFakeIndexedDb } from '@/lib/offlineCache.testHelper'
import { getActiveOfflineCacheScope, resetOfflineCacheForTests } from '@/lib/offlineCache'
import { listTimeline, warmScope } from '@/lib/timelineCache'

const sessions = Array.from({ length: 50 }, (_, i) => ({
    id: `s${i}`, updatedAt: 100, active: false, contentRevision: 10, thinking: false
})) as SessionSummary[]

afterEach(() => {
    resetOfflineCacheForTests()
    vi.useRealTimers()
})

it('honors a promoted session and a single changed version after a minute of unchanged summaries', async () => {
    vi.useFakeTimers()
    const query = new QueryClient()
    const warmMessages = vi.fn(async (id: string) => ({
        page: { direction: 'latest', epoch: 1 },
        messages: [{ id, content: 'x'.repeat(145000) }]
    }))
    const getSession = vi.fn(async (id: string) => ({ session: { id } }))
    const api = { warmMessages, getSession } as unknown as ApiClient
    const hook = renderHook((list: SessionSummary[]) => useEagerSessionPrefetch(api, list, false, true, true), {
        initialProps: sessions,
        wrapper: ({ children }: PropsWithChildren) => <QueryClientProvider client={query}>{children}</QueryClientProvider>
    })
    const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    try {
        await settle()
        expect(warmMessages.mock.calls.length).toBeLessThan(50)
        expect(warmMessages.mock.calls.length).toBeGreaterThan(20)
        warmMessages.mockClear()
        getSession.mockClear()
        hook.rerender(sessions.map(row => ({ ...row, activeAt: 200 })))
        await settle()
        expect(warmMessages).not.toHaveBeenCalled()
        expect(getSession).not.toHaveBeenCalled()
        hook.rerender(sessions.map((row, index) => index === 49 ? { ...row, pinned: true }
            : index === 1 ? { ...row, contentRevision: 11 } : row))
        await settle()
        expect(warmMessages.mock.calls.map(([id]) => id)).toEqual(['s49', 's1'])
    } finally { hook.unmount(); query.clear() }
})

it('does not displace high-priority baseline seeds with lower-ranked large pages on each reload', async () => {
    vi.useFakeTimers()
    const db = installFakeIndexedDb()
    const warmMessages = vi.fn(async (id: string) => ({
        page: { direction: 'latest', epoch: 1 },
        messages: [{ id, content: 'x'.repeat(145000) }]
    }))
    async function visit() {
        const query = new QueryClient()
        const api = { warmMessages, getSession: async (id: string) => ({ session: { id } }) } as unknown as ApiClient
        const hook = renderHook(() => useEagerSessionPrefetch(api, sessions, false, true, true), {
            wrapper: ({ children }: PropsWithChildren) => <QueryClientProvider client={query}>{children}</QueryClientProvider>
        })
        try {
            await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
            return await listTimeline(warmScope(getActiveOfflineCacheScope()))
        } finally { hook.unmount(); query.clear() }
    }
    try {
        const cold = await visit()
        expect(cold.length).toBeGreaterThan(20)
        expect(cold.length).toBeLessThan(50)
        expect(cold.map(e => e.sessionId)).toContain('s0')
        expect(warmMessages).toHaveBeenCalledTimes(cold.length)
        warmMessages.mockClear()
        const repeat = await visit()
        expect(repeat.map(e => e.sessionId).sort()).toEqual(cold.map(e => e.sessionId).sort())
        expect(warmMessages).not.toHaveBeenCalled()
    } finally { db.restore() }
})
