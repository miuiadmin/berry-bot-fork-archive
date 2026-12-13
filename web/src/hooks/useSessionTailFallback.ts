import { useCallback, useEffect, useRef } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { SessionResponse, SessionsResponse, SyncEvent } from '@/types/api'
import {
    activateMessageWindow,
    clearMessageWindow,
    getMessageWindowEpoch,
    ingestIncomingMessages,
    recoverWindowAfterGapResume,
    rewindMessageWindow,
    syncTailMessages
} from '@/lib/windowStoreBridge'
import { queryKeys } from '@/lib/query-keys'

// A heartbeat proves the connection is alive, not that this chat is caught up.
export const SESSION_TAIL_BUSY_TICK_MS = 5_000
export const SESSION_TAIL_IDLE_MIN_GAP_MS = 15_000
const WAKE_COALESCE_MS = 1_000
const FINISH_SETTLE_MS = 250

// Repair only an existing list row after a real detail read. Do not turn a
// single session probe into a fresh stamp for the entire sessions query.
function reconcileListActivity(client: QueryClient, id: string) {
    const session = client.getQueryData<SessionResponse>(queryKeys.session(id))?.session
    const list = client.getQueryState<SessionsResponse>(queryKeys.sessions)
    if (!session || session.id !== id || !list?.data || list.isInvalidated) return
    const index = list.data.sessions.findIndex(row => row.id === id)
    const row = list.data.sessions[index]
    if (!row || row.activeAt > session.activeAt || (row.active === session.active && row.thinking === session.thinking)) return
    const sessions = list.data.sessions.slice()
    sessions[index] = { ...row, active: session.active, activeAt: session.activeAt, thinking: session.thinking }
    client.setQueryData(queryKeys.sessions, { ...list.data, sessions }, { updatedAt: list.dataUpdatedAt })
}

export function useSessionTailFallback(options: {
    api: ApiClient | null
    sessionId: string | null
    queryClient: QueryClient
    /** Stream health no longer suppresses foreground reconciliation. */
    sseConnected?: boolean
}): (event: SyncEvent) => void {
    const { api, sessionId, queryClient } = options
    const sessionIdRef = useRef(sessionId)
    sessionIdRef.current = sessionId
    const apiRef = useRef(api)
    apiRef.current = api

    // The global stream can still carry messages when the session stream is down.
    const handleGlobalEvent = useCallback((event: SyncEvent) => {
        const selectedId = sessionIdRef.current
        if (!selectedId || !('sessionId' in event) || event.sessionId !== selectedId) {
            return
        }
        if (event.type === 'message-received') {
            // Only extend a window the user has actually opened; seeding a
            // window from one event would race the full page load.
            if (getMessageWindowEpoch(selectedId) !== null) {
                ingestIncomingMessages(selectedId, [event.message])
            }
            return
        }
        if (event.type === 'messages-invalidated') {
            if (event.reason === 'rewind' && event.truncateFromLocalId) {
                rewindMessageWindow(selectedId, event.truncateFromLocalId)
            } else {
                clearMessageWindow(selectedId)
                // The window is rebuilt from its first page's twenty rows; the
                // stream is connected, so no handshake follows to ask for the
                // page behind them. The rebuild is an open, and reconciles as one.
                activateMessageWindow(selectedId, { reconcileAfterFirstPage: true })
            }
            const currentApi = apiRef.current
            if (currentApi) {
                void syncTailMessages(currentApi, selectedId)
            }
        }
    }, [])

    useEffect(() => {
        if (!api || !sessionId) return
        const detailKey = queryKeys.session(sessionId)
        const currentThinking = () => queryClient.getQueryData<SessionResponse>(detailKey)?.session?.thinking
            ?? queryClient.getQueryData<SessionsResponse>(queryKeys.sessions)?.sessions.find(row => row.id === sessionId)?.thinking
        let thinking = currentThinking()
        let stopped = false
        let lastCheck = Date.now()
        let lastWake = -Infinity
        let pendingFinish = false
        let pendingWake = false
        let timer: number | undefined
        let finishTimer: number | undefined
        let checkingTail = false
        const visible = () => !stopped && document.visibilityState === 'visible' && navigator.onLine !== false

        // A periodic check joins any current sync; it must not queue an endless
        // train of trailing runs on a slow connection. Only a turn ending requires
        // a subsequent authoritative page (including same-id tool updates).
        const checkTail = async () => {
            if (!visible() || checkingTail || finishTimer !== undefined) return
            const finish = pendingFinish
            const waking = pendingWake
            pendingWake = false
            pendingFinish = false
            checkingTail = true
            try {
                // Both bridge paths respect the search lock. The store owns the
                // reconciling/failed indicators and its own page retry ladder.
                if (finish) await recoverWindowAfterGapResume(api, sessionId)
                else if (waking) await syncTailMessages(api, sessionId, { ensureAfterCurrent: true })
                else await syncTailMessages(api, sessionId)
            } catch {
                // A rejected transport must not block the next scheduled check.
                if (finish) pendingFinish = true
                return
            } finally {
                checkingTail = false
                if (finish && !stopped) schedule()
            }
            if (pendingFinish || pendingWake) void checkTail()
        }

        // Both streams and the independent detail read update this same cache.
        // Observe the selected chat before a short true -> false turn can fall
        // entirely between timer ticks. Do not infer an end from a cache miss.
        const unsubscribe = queryClient.getQueryCache().subscribe(event => {
            if (event.type !== 'updated' || event.action.type !== 'success') return
            const [key, id] = event.query.queryKey
            if (key !== queryKeys.sessions[0] && !(key === detailKey[0] && id === sessionId)) return
            if (key === detailKey[0] && !event.action.manual) reconcileListActivity(queryClient, sessionId)
            const next = currentThinking()
            if (next === undefined || next === thinking) return
            const finished = thinking === true && !next
            thinking = next
            if (!finished) {
                schedule()
                return
            }
            pendingFinish = true
            if (finishTimer !== undefined) return
            finishTimer = window.setTimeout(() => {
                finishTimer = undefined
                void checkTail()
            }, FINISH_SETTLE_MS)
        })

        const check = () => {
            lastCheck = Date.now()
            // Reuse useSession's readSessionWithLiveUpdates and version guards.
            // A missing final thinking:false patch must not leave the chat busy
            // forever. Never cancel a detail request already owned by the page.
            void queryClient.refetchQueries({ queryKey: detailKey, exact: true, type: 'active' }, { cancelRefetch: false })
            void checkTail()
            schedule()
        }
        const schedule = () => {
            window.clearTimeout(timer)
            if (!visible()) return
            const gap = thinking || pendingFinish ? SESSION_TAIL_BUSY_TICK_MS : SESSION_TAIL_IDLE_MIN_GAP_MS
            timer = window.setTimeout(() => {
                if (visible()) check()
            }, Math.max(0, lastCheck + gap - Date.now()))
        }
        const wake = () => {
            if (!visible() || Date.now() - lastWake < WAKE_COALESCE_MS) {
                schedule()
                return
            }
            lastWake = Date.now()
            pendingWake = true
            check()
        }
        const onPageShow = (event: PageTransitionEvent) => {
            if (event.persisted) wake()
        }
        schedule()
        document.addEventListener('visibilitychange', wake)
        window.addEventListener('online', wake)
        window.addEventListener('offline', wake)
        window.addEventListener('pageshow', onPageShow)
        return () => {
            stopped = true
            unsubscribe()
            window.clearTimeout(timer)
            window.clearTimeout(finishTimer)
            document.removeEventListener('visibilitychange', wake)
            window.removeEventListener('online', wake)
            window.removeEventListener('offline', wake)
            window.removeEventListener('pageshow', onPageShow)
        }
    }, [api, sessionId, queryClient])

    return handleGlobalEvent
}
