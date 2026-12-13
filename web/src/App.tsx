import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Outlet, useLocation, useMatchRoute, useRouter } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { getTelegramWebApp, isTelegramApp } from '@/hooks/useTelegram'
import { initializeChatSurfaceColors } from '@/hooks/useChatSurfaceColors'
import { initializeTheme } from '@/hooks/useTheme'
import { initializeThemeColors } from '@/hooks/useThemeColors'
import { useAuth } from '@/hooks/useAuth'
import { useOnlineStatus } from '@/hooks/useOnlineStatus'
import { authConnectionMessage } from '@/lib/authConnection'
import { useAuthSource } from '@/hooks/useAuthSource'
import { useServerUrl } from '@/hooks/useServerUrl'
import { useSSE, type SseConnectInfo } from '@/hooks/useSSE'
import { useDelayedFlag } from '@/hooks/useDelayedFlag'
import { useSessions } from '@/hooks/queries/useSessions'
import { useReconnectingState } from '@/hooks/useReconnectingState'
import { reportSseConnected, reportSseDisconnected, useSseConnected } from '@/lib/sseHealth'
import { noteSseDisconnected } from '@/lib/sseTelemetryObserver'
import { recordSessionEntry } from '@/chat/sessionVisitTelemetry'
import { telemetryClient } from '@/lib/telemetryClient'
import { useSyncingState } from '@/hooks/useSyncingState'
import { pushNotificationsDisabled, usePushNotifications } from '@/hooks/usePushNotifications'
import { useViewportHeight } from '@/hooks/useViewportHeight'
import { useVisibilityReporter } from '@/hooks/useVisibilityReporter'
import { APP_SSE_STALE_ONLY_PREFIXES, appGapResyncQueue, getAppSseResyncRefreshes, type GapResyncTask } from '@/lib/sseResync'
import { refreshAllAgyCatalogs } from '@/lib/agyCatalogAnnouncement'
import { AppContextProvider } from '@/lib/app-context'
import { activateMessageWindow, clearMessageWindow, collectWindowInventory, recoverWindowAfterGapResume, rewindMessageWindow, syncTailMessages, windowNeedsReconcile } from '@/lib/windowStoreBridge'
import { sessionHandshakeAction } from '@/lib/sessionStreamHandshake'
import { useAppGoBack } from '@/hooks/useAppGoBack'
import { useSessionTailFallback } from '@/hooks/useSessionTailFallback'
import { useTranslation } from '@/lib/use-translation'
import { translateIncomingToast } from '@/lib/incoming-toast'
import { VoiceProvider } from '@/lib/voice-context'
import { requireHubUrlForLogin } from '@/lib/runtime-config'
import { getAppGlobalSseSubscription, getAppSessionSseSubscription } from '@/lib/appSseSubscriptions'
import { canUseAppBadging, useAppBadge } from '@/hooks/useAppBadge'
import { useAppBadgePreference } from '@/hooks/useAppBadgePreference'
import { LoginPrompt } from '@/components/LoginPrompt'
import { SessionActionErrorDialog } from '@/components/SessionActionErrorDialog'
import { InstallPrompt } from '@/components/InstallPrompt'
import { OfflineBanner } from '@/components/OfflineBanner'
import { PwaUpdateBanner } from '@/components/PwaUpdateBanner'
import { StatusStack } from '@/components/StatusStack'
import { useStatusStackMode } from '@/hooks/useStatusStackMode'
import { SyncingBanner } from '@/components/SyncingBanner'
import { ReconnectingBanner } from '@/components/ReconnectingBanner'
import { VoiceErrorBanner } from '@/components/VoiceErrorBanner'
import { RunnerVersionSkewBanner } from '@/components/RunnerVersionSkewBanner'
import { AbortedSendReconciler } from '@/components/AbortedSendReconciler'
import { LoadingState } from '@/components/LoadingState'
import { ToastContainer } from '@/components/ToastContainer'
import { PwaUpdateProvider } from '@/lib/pwa-update-context'
import { ToastProvider, useAddToast } from '@/lib/toast-context'
import { getNotificationClickHref, NOTIFICATION_CLICK_ACK_TYPE } from '@/lib/notificationClick'
import {
    buildOfflineCacheScope,
    clearOfflineAuthHint,
    clearOfflineScope,
    decodeJwtClaims,
    isIndexedDbAvailable,
    readOfflineMeta,
    setActiveOfflineCacheScope,
    writeOfflineMeta
} from '@/lib/offlineCache'
import type { Machine, SessionSummary, SyncEvent } from '@/types/api'

type ToastEvent = Extract<SyncEvent, { type: 'toast' }>

const REQUIRE_SERVER_URL = requireHubUrlForLogin()
/** Matches the native apps: transient connection states show after 2s. */
const CONNECTION_STATUS_DELAY_MS = 2_000

/**
 * The signed-out screens carry the update card too, in the same top column the signed-in shell uses: same component,
 * same flow, same safe-area owner. They used to keep their own copy of the measured padding, and the card floated over
 * the login form's top-right control (2026-12-11 audit, W2).
 *
 * It reads the placement preference itself rather than taking it as an argument: the signed-out screens are returned
 * from seven early exits of `AppInner`, and a shell that has to be threaded through all seven is a shell that will
 * eventually be missed at one of them.
 */
function PwaBannerShell({ children }: { children: ReactNode }) {
    const { statusStackMode } = useStatusStackMode()
    return (
        <StatusStack mode={statusStackMode} slots={{ 'pwa-update': <PwaUpdateBanner /> }}>
            {children}
        </StatusStack>
    )
}

function withPwaBanner(content: ReactNode) {
    return <PwaBannerShell>{content}</PwaBannerShell>
}

export function App() {
    return (
        <ToastProvider>
            <PwaUpdateProvider>
                <AppInner />
            </PwaUpdateProvider>
        </ToastProvider>
    )
}

function AppInner() {
    const { t } = useTranslation()
    const { statusStackMode } = useStatusStackMode()
    const { serverUrl, baseUrl, activeTransportOrigin, endpointPool, setServerUrl, clearServerUrl } = useServerUrl()
    const { authSource, isLoading: isAuthSourceLoading, setAccessToken, setPasskeySession, clearAuth } = useAuthSource(baseUrl)
    const { token, api, isLoading: isAuthLoading, error: authError, needsBinding, connectionError, retryConnection, cancelRecovery, bind, handleSseClosed } = useAuth(authSource, baseUrl)
    const isOnline = useOnlineStatus()
    const connectionMessage = connectionError ? authConnectionMessage(connectionError, isOnline) : null
    const [titleSuggestionAvailable, setTitleSuggestionAvailable] = useState(false)
    const goBack = useAppGoBack()
    const pathname = useLocation({ select: (location) => location.pathname })
    const matchRoute = useMatchRoute()
    const router = useRouter()
    const addToast = useAddToast()

    useEffect(() => {
        let cancelled = false
        setTitleSuggestionAvailable(false)
        if (!api) return () => { cancelled = true }

        void api.getHealth()
            .then((health) => {
                if (!cancelled) {
                    setTitleSuggestionAvailable(health.capabilities?.titleSuggestion === true)
                }
            })
            .catch(() => {
                if (!cancelled) setTitleSuggestionAvailable(false)
            })

        return () => {
            cancelled = true
        }
    }, [api])

    useEffect(() => {
        const tg = getTelegramWebApp()
        tg?.ready()
        tg?.expand()
        initializeTheme()
        initializeThemeColors()
        initializeChatSurfaceColors()
    }, [])

    useEffect(() => {
        if (!('serviceWorker' in navigator)) {
            return
        }

        const handleServiceWorkerMessage = (event: MessageEvent<unknown>) => {
            const href = getNotificationClickHref(event.data, window.location.origin)
            if (!href) return
            // Observation only (session_open entry): a SW notification click
            // that lands on a session page classifies the open as deep-link.
            try {
                const match = new URL(href, window.location.origin).pathname.match(/^\/(?:[^/]+\/)?sessions\/([^/?#]+)/)
                const targetSessionId = match?.[1]
                if (targetSessionId) {
                    recordSessionEntry(decodeURIComponent(targetSessionId), 'deep-link')
                }
            } catch {
                // fail-silent
            }
            const currentHref = `${window.location.pathname}${window.location.search}${window.location.hash}`
            if (currentHref !== href) {
                router.history.push(href)
            }
            event.ports[0]?.postMessage({ type: NOTIFICATION_CLICK_ACK_TYPE })
        }

        navigator.serviceWorker.addEventListener('message', handleServiceWorkerMessage)
        return () => {
            navigator.serviceWorker.removeEventListener('message', handleServiceWorkerMessage)
        }
    }, [router])

    // Track visual viewport height for mobile keyboard avoidance (see useViewportHeight.ts)
    useViewportHeight()

    useEffect(() => {
        const preventDefault = (event: Event) => {
            event.preventDefault()
        }

        const onWheel = (event: WheelEvent) => {
            if (event.ctrlKey) {
                event.preventDefault()
            }
        }

        const onKeyDown = (event: KeyboardEvent) => {
            const modifier = event.ctrlKey || event.metaKey
            if (!modifier) return
            if (event.key === '+' || event.key === '-' || event.key === '=' || event.key === '0') {
                event.preventDefault()
            }
        }

        document.addEventListener('gesturestart', preventDefault as EventListener, { passive: false })
        document.addEventListener('gesturechange', preventDefault as EventListener, { passive: false })
        document.addEventListener('gestureend', preventDefault as EventListener, { passive: false })

        window.addEventListener('wheel', onWheel, { passive: false })
        window.addEventListener('keydown', onKeyDown)

        return () => {
            document.removeEventListener('gesturestart', preventDefault as EventListener)
            document.removeEventListener('gesturechange', preventDefault as EventListener)
            document.removeEventListener('gestureend', preventDefault as EventListener)

            window.removeEventListener('wheel', onWheel)
            window.removeEventListener('keydown', onKeyDown)
        }
    }, [])

    useEffect(() => {
        const tg = getTelegramWebApp()
        const backButton = tg?.BackButton
        if (!backButton) return

        if (pathname === '/' || pathname === '/sessions') {
            backButton.offClick(goBack)
            backButton.hide()
            return
        }

        backButton.show()
        backButton.onClick(goBack)
        return () => {
            backButton.offClick(goBack)
            backButton.hide()
        }
    }, [goBack, pathname])
    const queryClient = useQueryClient()
    // The files routes can render beside a still-mounted chat (wide viewports),
    // so keep the session's message stream selected there too.
    const sessionMatch = matchRoute({ to: '/sessions/$sessionId' })
        || matchRoute({ to: '/sessions/$sessionId/files' })
        || matchRoute({ to: '/sessions/$sessionId/file' })
    const selectedSessionId = sessionMatch && sessionMatch.sessionId !== 'new' ? sessionMatch.sessionId : null
    // The terminal sub-route mounts `useSession` without opening a session message stream.
    const terminalMatch = matchRoute({ to: '/sessions/$sessionId/terminal' })
    const detailSessionId = selectedSessionId
        ?? (terminalMatch && terminalMatch.sessionId !== 'new' ? terminalMatch.sessionId : null)
    const { isSyncing, startSync, endSync } = useSyncingState()
    const {
        isReconnecting: sseDisconnected,
        reason: sseDisconnectReason,
        reportConnect: reportSseConnect,
        reportDisconnect: reportSseDisconnect
    } = useReconnectingState()
    // The open conversation's own stream. It can drop while the list's stays up — one connection cut
    // and the other not — and the conversation then stands still; it was only written down (telemetry).
    const {
        isReconnecting: sessionStreamDisconnected,
        reason: sessionStreamDisconnectReason,
        reportConnect: reportSessionStreamConnect,
        reportDisconnect: reportSessionStreamDisconnect
    } = useReconnectingState()
    const syncTokenRef = useRef(0)
    /** The open conversation's own stream counts its handshakes separately: they share the resync queue with the global stream's. */
    const sessionSyncTokenRef = useRef(0)
    // Read by a resync step when its turn comes, which can be after the app has moved to another conversation.
    const selectedSessionIdRef = useRef<string | null>(selectedSessionId)
    selectedSessionIdRef.current = selectedSessionId
    const isFirstConnectRef = useRef(true)
    const baseUrlRef = useRef(baseUrl)
    const pushPromptedRef = useRef(false)
    const { appBadgeEnabled: appBadgePreferenceEnabled } = useAppBadgePreference()
    const appBadgeEnabled = Boolean(api && token && appBadgePreferenceEnabled && canUseAppBadging())
    const {
        sessions: appBadgeSessions,
        isLoading: appBadgeSessionsLoading,
        error: appBadgeSessionsError,
    } = useSessions(api, { enabled: appBadgeEnabled })
    useAppBadge({
        enabled: appBadgeEnabled,
        scope: baseUrl,
        sessions: appBadgeSessions,
        isLoading: appBadgeSessionsLoading,
        hasError: Boolean(appBadgeSessionsError),
    })
    const { isSupported: isPushSupported, permission: pushPermission, subscribe } = usePushNotifications(api)

    useEffect(() => {
        if (baseUrlRef.current === baseUrl) {
            return
        }
        baseUrlRef.current = baseUrl
        bootstrappedBaseUrlRef.current = null
        isFirstConnectRef.current = true
        syncTokenRef.current += 1
        sessionSyncTokenRef.current += 1
        // What a resync still had waiting is for the hub just left.
        appGapResyncQueue.pruneCancelled()
        queryClient.clear()
    }, [baseUrl, queryClient])

    const offlineScope = useMemo(
        () => buildOfflineCacheScope(baseUrl, token ? decodeJwtClaims(token).ns : 'default'),
        [baseUrl, token]
    )

    useEffect(() => {
        setActiveOfflineCacheScope(offlineScope)
    }, [offlineScope])

    // Cold-start offline seed: hydrate cached sessions & machines from IndexedDB
    // immediately so the list paints at 0ms while POST /api/auth + GET /api/bootstrap
    // refresh silently in the background (`updatedAt: 0` marks seeds stale).
    useEffect(() => {
        if (!token || !isIndexedDbAvailable()) return
        let cancelled = false
        void Promise.all([
            readOfflineMeta<SessionSummary[]>(offlineScope, 'sessions'),
            readOfflineMeta<Machine[]>(offlineScope, 'machines')
        ]).then(([cachedSessions, cachedMachines]) => {
            if (cancelled) return
            if (Array.isArray(cachedSessions) && cachedSessions.length > 0) {
                queryClient.setQueryData(['sessions'], (prev: unknown) => prev ?? { sessions: cachedSessions }, { updatedAt: 0 })
            }
            if (Array.isArray(cachedMachines) && cachedMachines.length > 0) {
                queryClient.setQueryData(['machines'], (prev: unknown) => prev ?? { machines: cachedMachines }, { updatedAt: 0 })
            }
        }).catch(() => {
            // fail-silent
        })
        return () => {
            cancelled = true
        }
    }, [offlineScope, token, queryClient])

    useEffect(() => {
        sessionSyncTokenRef.current += 1
        appGapResyncQueue.pruneCancelled()
    }, [selectedSessionId])

    // Cold-start consolidator: one GET /api/bootstrap seeds the three
    // first-paint query caches (sessions slim list, machines, features) so
    // their mounted queries resolve from cache with zero extra round trips.
    // Each seed uses the exact payload shape of its standalone endpoint;
    // the queries' own fetches still run per their staleness rules and
    // simply find warm data instead of a cold network leg.
    const bootstrappedBaseUrlRef = useRef<string | null>(null)
    useEffect(() => {
        if (!api || !token || bootstrappedBaseUrlRef.current === baseUrlRef.current) return
        bootstrappedBaseUrlRef.current = baseUrlRef.current
        const scopeForBootstrap = offlineScope
        let cancelled = false
        void api.getBootstrap().then((payload) => {
            if (cancelled) return
            // Seed into EMPTY or offline-seeded (`dataUpdatedAt === 0`) caches:
            // never roll back fresher live network/SSE data (`dataUpdatedAt > 0`).
            const sessionsState = queryClient.getQueryState(['sessions'])
            if (!sessionsState || sessionsState.data === undefined || sessionsState.dataUpdatedAt === 0) {
                queryClient.setQueryData(['sessions'], { sessions: payload.sessions })
            }
            const machinesState = queryClient.getQueryState(['machines'])
            if (!machinesState || machinesState.data === undefined || machinesState.dataUpdatedAt === 0) {
                queryClient.setQueryData(['machines'], { machines: payload.machines })
            }
            queryClient.setQueryData(['features'], (prev: unknown) => prev ?? payload.features)
            if (isIndexedDbAvailable()) {
                void writeOfflineMeta(scopeForBootstrap, 'sessions', payload.sessions)
                void writeOfflineMeta(scopeForBootstrap, 'machines', payload.machines)
            }
        }).catch(() => {
            // A failed bootstrap leg is not fatal: the per-key queries fall
            // back to their own network fetches exactly as before.
            bootstrappedBaseUrlRef.current = null
        })
        return () => {
            cancelled = true
        }
    }, [api, token, offlineScope, queryClient])

    const clearSignInUrl = useCallback((dropLaunchData = false) => {
        const cleanParams = (value: string, prefix: '?' | '#') => {
            const params = new URLSearchParams(value.slice(1))
            let changed = false
            for (const key of [...params.keys()]) {
                if (['token', 'server', 'hub'].includes(key) || dropLaunchData && (key === 'initData' || key === 'startapp' || key.startsWith('tgWebApp'))) {
                    params.delete(key); changed = true
                }
            }
            const cleaned = params.toString()
            return changed ? cleaned ? prefix + cleaned : '' : value
        }
        const { pathname, search, hash, state } = router.history.location
        const browserUrl = new URL(window.location.href)
        const nextHref = pathname + cleanParams(search, '?') + (dropLaunchData ? cleanParams(hash, '#') : hash)
        const browserHref = browserUrl.pathname + cleanParams(browserUrl.search, '?') + (dropLaunchData ? cleanParams(browserUrl.hash, '#') : browserUrl.hash)
        if (nextHref !== pathname + search + hash) router.history.replace(nextHref, state)
        // Telegram bootstrap may use memory history; auth reads the real URL.
        if (browserHref !== browserUrl.pathname + browserUrl.search + browserUrl.hash) window.history.replaceState(window.history.state, '', browserHref)
    }, [router])
    // Clean up direct access links after success or an explicit abandoned recovery.
    useEffect(() => { if (token && api) clearSignInUrl() }, [token, api, clearSignInUrl])
    const abandonRecovery = useCallback(() => {
        if (authSource?.type === 'telegram' || isTelegramApp()) return
        cancelRecovery()
        // Without a token offlineScope is inferred (default); never remove a
        // different account's windows when abandoning a failed sign-in.
        if (token) void clearOfflineScope(offlineScope)
        else void clearOfflineAuthHint(offlineScope)
        clearAuth()
        clearSignInUrl(true)
    }, [authSource, cancelRecovery, clearSignInUrl, clearAuth, offlineScope, token])

    useEffect(() => {
        if (!api || !token) {
            pushPromptedRef.current = false
            return
        }
        if (isTelegramApp() || !isPushSupported) {
            return
        }
        if (pushPromptedRef.current) {
            return
        }
        pushPromptedRef.current = true

        const run = async () => {
            if (pushPermission === 'granted' && !pushNotificationsDisabled()) {
                await subscribe()
            }
        }

        void run()
    }, [api, isPushSupported, pushPermission, subscribe, token])

    const handleSseConnect = useCallback((info: SseConnectInfo) => {
        // Clear disconnected state on successful connection
        reportSseConnect()
        reportSseConnected()

        const isFirstConnect = isFirstConnectRef.current
        // The open conversation's own detail and task list are read again; the rest is marked out of date below.
        const refreshes = getAppSseResyncRefreshes(info, isFirstConnect, detailSessionId)

        // The hub replayed every event missed during the gap, so the caches
        // are already consistent - the full refetch below would only re-download
        // what the replay just delivered. First connects and long gaps arrive
        // with resumed=false and take the resync path.
        if (refreshes.length === 0) {
            return
        }

        // Increment token to track this specific connection. What the resync before it still had
        // waiting is let go: this one asks for the same things again.
        const token = ++syncTokenRef.current
        appGapResyncQueue.pruneCancelled()
        const isCancelled = () => syncTokenRef.current !== token
        const openSessionId = selectedSessionId

        // Only force show banner on first connect (page load)
        // Subsequent connects (session switches) use non-forced mode
        // which only shows banner when returning from background
        if (isFirstConnect) {
            isFirstConnectRef.current = false
            startSync({ force: true })
        } else {
            startSync()
        }

        // Every other conversation's cached detail and task list is only marked out of date: it is read
        // again when something next uses it, not now, on a line that has just come back.
        for (const queryKey of APP_SSE_STALE_ONLY_PREFIXES) {
            void queryClient.invalidateQueries({ queryKey, refetchType: 'none' })
        }

        // Three at a time at most, the open conversation and the session list first. The whole resync is in
        // line before a place is given: asked for one by one, each request is let through as it arrives.
        const tasks: GapResyncTask[] = []
        if (openSessionId && api) {
            tasks.push({
                key: `messages:${openSessionId}`,
                priority: 'high',
                // Asked for a conversation left meanwhile: not this resync's to read.
                isCancelled: () => isCancelled() || selectedSessionIdRef.current !== openSessionId,
                run: () => recoverWindowAfterGapResume(api, openSessionId)
            })
        }
        for (const refresh of refreshes) {
            tasks.push({
                priority: refresh.priority,
                isCancelled,
                run: () => queryClient.invalidateQueries({ queryKey: refresh.queryKey })
            })
        }
        tasks.push({
            priority: 'normal',
            isCancelled,
            run: () => refreshAllAgyCatalogs(queryClient)
        })

        Promise.allSettled(appGapResyncQueue.enqueueBatch(tasks))
            .then((results) => {
                for (const result of results) {
                    if (result.status === 'rejected') {
                        console.error('Failed to invalidate queries on SSE connect:', result.reason)
                    }
                }
            })
            .finally(() => {
                // Only end sync if this is still the latest connection
                if (syncTokenRef.current === token) {
                    endSync()
                }
            })
    }, [api, queryClient, selectedSessionId, detailSessionId, startSync, endSync, reportSseConnect])

    const handleSseDisconnect = useCallback((reason: string) => {
        reportSseDisconnected()
        // Observation only (sse_anomaly disconnect + storm window, diag).
        try {
            noteSseDisconnected('global', reason, document.hidden)
        } catch {
            // fail-silent
        }
        // Only show reconnecting banner if we've already connected once
        if (!isFirstConnectRef.current) {
            reportSseDisconnect(reason)
        }
    }, [reportSseDisconnect])

    const handleSseEvent = useCallback((event: SyncEvent) => {
        if (event.type !== 'messages-invalidated') {
            return
        }
        if (!api || event.sessionId !== selectedSessionId) {
            return
        }
        if (event.reason === 'rewind' && event.truncateFromLocalId) {
            rewindMessageWindow(event.sessionId, event.truncateFromLocalId)
        } else {
            clearMessageWindow(event.sessionId)
            // Rebuilt from its first page's twenty rows with the stream already
            // connected: nothing would ask for the page behind them otherwise.
            activateMessageWindow(event.sessionId, { reconcileAfterFirstPage: true })
        }
        void syncTailMessages(api, event.sessionId)
    }, [api, selectedSessionId])

    const handleSessionSseConnect = useCallback((info: SseConnectInfo) => {
        reportSessionStreamConnect()
        if (!api || !selectedSessionId) {
            return
        }
        const action = sessionHandshakeAction(info, selectedSessionId, windowNeedsReconcile(selectedSessionId))
        if (action === 'ignore' || action === 'nothing') {
            return
        }
        const sessionId = selectedSessionId
        // This stream's steps share the queue with the global stream's resync: two handshakes of one gap
        // are one load on the line. They are counted against this stream's handshakes, not the global
        // stream's: which of the two lands first is a matter of milliseconds, and a global resync that
        // lands second must not let go of this stream's queued-state check. Nor the other way round.
        const sessionToken = ++sessionSyncTokenRef.current
        appGapResyncQueue.pruneCancelled()
        const isCancelled = () => sessionSyncTokenRef.current !== sessionToken
            || selectedSessionIdRef.current !== sessionId

        if (action === 'queued-state') {
            // The stream's first connection, the open having reconciled by
            // itself (or doing so): only the queued-state snapshot is still
            // this connection's to check, and it needs no tail sync first.
            void appGapResyncQueue.enqueue({
                isCancelled,
                run: async () => {
                    const { reconcileQueuedStateAfterConnect } = await import('@/lib/queued-state-reconciliation')
                    await reconcileQueuedStateAfterConnect(api, sessionId, { sync: false })
                }
            }).catch((error) => {
                console.error('Failed to reconcile queued state after SSE connect:', error)
            })
            return
        }
        const recover = appGapResyncQueue.enqueue({
            key: `messages:${sessionId}`,
            priority: 'high',
            isCancelled,
            run: () => recoverWindowAfterGapResume(api, sessionId)
        }).catch((error) => {
            console.error('Failed to recover the message window after an SSE gap:', error)
        })
        // Check queued-state once the message recovery finishes rather than holding a second slot waiting on it.
        void recover.finally(() => {
            if (isCancelled()) return
            void appGapResyncQueue.enqueue({
                isCancelled,
                run: async () => {
                    const { reconcileQueuedStateAfterConnect } = await import('@/lib/queued-state-reconciliation')
                    await reconcileQueuedStateAfterConnect(api, sessionId, { sync: false })
                }
            }).catch((error) => {
                console.error('Failed to reconcile queued state after SSE connect:', error)
            })
        })
    }, [api, selectedSessionId, reportSessionStreamConnect])

    // The session-scoped connection's drop: said by the banner like the global one's, and written down
    // (sse_anomaly disconnect + storm) as before.
    const handleSessionSseDisconnect = useCallback((reason: string) => {
        reportSessionStreamDisconnect(reason)
        try {
            noteSseDisconnected('full', reason, document.hidden)
        } catch {
            // fail-silent
        }
    }, [reportSessionStreamDisconnect])

    const handleToast = useCallback((event: ToastEvent) => {
        const localized = translateIncomingToast(event.data.title, event.data.body, t)
        addToast({
            title: localized.title,
            body: localized.body,
            sessionId: event.data.sessionId,
            url: event.data.url
        })
    }, [addToast, t])

    const globalEventSubscription = useMemo(() => getAppGlobalSseSubscription(), [])
    const sessionEventSubscription = useMemo(
        () => getAppSessionSseSubscription(selectedSessionId),
        [selectedSessionId]
    )
    const globalSseConnected = useSseConnected()
    const tailFallbackSseConnected = globalSseConnected && (!sessionEventSubscription || !sessionStreamDisconnected)
    // Ingest the selected session's messages from the global stream and keep
    // its tail converging while the session-scoped EventSource is down
    // (reconnect backoff, hidden tab, mobile backgrounding).
    const handleGlobalSessionEvent = useSessionTailFallback({
        api,
        sessionId: selectedSessionId,
        queryClient,
        sseConnected: tailFallbackSseConnected
    })
    const sseEnabled = Boolean(api && token)

    const {
        subscriptionId: globalSubscriptionId,
        subscriptionVisibility: globalSubscriptionVisibility,
        isSharedFollower: globalIsSharedFollower
    } = useSSE({
        enabled: sseEnabled,
        token: token ?? '',
        baseUrl,
        transportOrigin: activeTransportOrigin,
        endpointPool: endpointPool ?? undefined,
        subscription: globalEventSubscription,
        scope: 'global',
        summaryOnly: true,
        hubClock: api?.hubClock,
        onConnect: handleSseConnect,
        onDisconnect: handleSseDisconnect,
        onAuthError: handleSseClosed,
        onEvent: handleGlobalSessionEvent,
        onToast: handleToast
    })

    const handleStreamGap = useCallback((gapSessionId: string) => {
        if (!api) return
        void syncTailMessages(api, gapSessionId)
    }, [api])

    const { subscriptionId: sessionSubscriptionId, subscriptionVisibility: sessionSubscriptionVisibility } = useSSE({
        enabled: sseEnabled && Boolean(sessionEventSubscription),
        token: token ?? '',
        baseUrl,
        transportOrigin: activeTransportOrigin,
        endpointPool: endpointPool ?? undefined,
        subscription: sessionEventSubscription ?? undefined,
        scope: 'full',
        summaryOnly: false,
        streamDelta: true,
        onConnect: handleSessionSseConnect,
        onDisconnect: handleSessionSseDisconnect,
        onAuthError: handleSseClosed,
        onEvent: handleSseEvent,
        onStreamGap: handleStreamGap
    })

    // A conversation left for good is not a conversation whose stream is down: the next one's stream is another's.
    useEffect(() => {
        reportSessionStreamConnect()
    }, [sessionEventSubscription, reportSessionStreamConnect])

    const streamConnected = globalSubscriptionId !== null
    const sessionStreamDown = Boolean(sessionEventSubscription) && sessionStreamDisconnected
    const showReconnectingBanner = !isSyncing && (
        (!streamConnected && (Boolean(connectionError) || sseDisconnected || !isOnline))
        || sessionStreamDown
    )
    const showAuthRefreshBanner = streamConnected && !showReconnectingBanner && !isSyncing && isOnline && Boolean(connectionError)
    // The streams' own state has waited its two seconds after the drop (useReconnectingState): the banner
    // is shown as it is. The other transient states wait before showing; quick reconnects never flash.
    const revealReconnecting = showReconnectingBanner
    const revealAuthRefresh = useDelayedFlag(showAuthRefreshBanner, CONNECTION_STATUS_DELAY_MS)
    // One connection strip, one source: the reconnect and the auth-refresh failure are the same strip with different
    // words, so they can never be up together (they used to be two instances racing over one height field).
    const activeConnectionBanner = revealReconnecting
        ? 'reconnecting'
        : (revealAuthRefresh && streamConnected ? 'auth-refresh' : null)
    const revealSyncing = useDelayedFlag(isSyncing, CONNECTION_STATUS_DELAY_MS)

    useVisibilityReporter({
        api,
        subscriptionId: globalSubscriptionId,
        declaredVisibility: globalSubscriptionVisibility,
        enabled: sseEnabled && !globalIsSharedFollower
    })

    useVisibilityReporter({
        api,
        subscriptionId: sessionSubscriptionId,
        declaredVisibility: sessionSubscriptionVisibility,
        enabled: sseEnabled && Boolean(sessionEventSubscription)
    })

    // Observation only (client_window_inventory, ux): snapshot the
    // message-window cache on a 30-minute cadence plus each local-midnight
    // rollover, so day buckets line up with server-side daily rollups.
    // Windows are capped at the schema's 128 entries inside the collector.
    useEffect(() => {
        const emit = () => {
            try {
                telemetryClient.capture('ux', 'client_window_inventory', collectWindowInventory())
            } catch {
                // fail-silent
            }
        }
        const msUntilNextMidnight = () => {
            const now = new Date()
            const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0)
            return Math.max(1_000, next.getTime() - now.getTime())
        }
        const interval = window.setInterval(emit, 30 * 60 * 1000)
        let midnightTimer: number | null = null
        const scheduleMidnight = () => {
            midnightTimer = window.setTimeout(() => {
                midnightTimer = null
                emit()
                scheduleMidnight()
            }, msUntilNextMidnight())
        }
        scheduleMidnight()
        return () => {
            window.clearInterval(interval)
            if (midnightTimer !== null) {
                window.clearTimeout(midnightTimer)
            }
        }
    }, [])

    // Loading auth source
    if (isAuthSourceLoading) {
        return withPwaBanner(
            <div className="h-full flex items-center justify-center p-4">
                <LoadingState label={t('loading')} className="text-sm" />
            </div>,
        )
    }

    // No auth source (browser environment, not logged in)
    if (!authSource) {
        return withPwaBanner(
            <LoginPrompt
                onLogin={setAccessToken}
                onPasskeyLogin={setPasskeySession}
                baseUrl={baseUrl}
                serverUrl={serverUrl}
                setServerUrl={setServerUrl}
                clearServerUrl={clearServerUrl}
                requireServerUrl={REQUIRE_SERVER_URL}
            />,
        )
    }

    if (needsBinding) {
        return withPwaBanner(
            <LoginPrompt
                mode="bind"
                onBind={bind}
                baseUrl={baseUrl}
                serverUrl={serverUrl}
                setServerUrl={setServerUrl}
                clearServerUrl={clearServerUrl}
                requireServerUrl={REQUIRE_SERVER_URL}
                error={authError ?? undefined}
            />,
        )
    }

    if (connectionError && !token) {
        return withPwaBanner(
            <LoginPrompt
                mode="reconnect"
                onReconnect={retryConnection}
                onChooseHub={authSource.type === 'telegram' || isTelegramApp() ? undefined : abandonRecovery}
                error={connectionMessage}
                baseUrl={baseUrl}
                serverUrl={serverUrl}
                setServerUrl={setServerUrl}
                clearServerUrl={clearServerUrl}
                requireServerUrl={REQUIRE_SERVER_URL}
            />,
        )
    }

    // Authenticating (also covers the gap before useAuth effect starts)
    if (isAuthLoading || (authSource && !token && !authError)) {
        return withPwaBanner(
            <div className="h-full flex items-center justify-center p-4">
                <LoadingState label={t('authorizing')} className="text-sm" />
            </div>,
        )
    }

    // Auth error
    if (authError || !token || !api) {
        // If using an access token or passkey and auth failed, show login again
        if (authSource.type === 'accessToken' || authSource.type === 'passkey') {
            return withPwaBanner(
                <LoginPrompt
                    onLogin={setAccessToken}
                    onPasskeyLogin={setPasskeySession}
                    baseUrl={baseUrl}
                    serverUrl={serverUrl}
                    setServerUrl={setServerUrl}
                    clearServerUrl={clearServerUrl}
                    requireServerUrl={REQUIRE_SERVER_URL}
                    error={authError ?? t('login.error.authFailed')}
                />,
            )
        }

        // Telegram auth failed
        return withPwaBanner(
            <div className="p-4 space-y-3">
                <div className="text-base font-semibold">{t('login.title')}</div>
                <div className="text-sm text-red-600">
                    {authError ?? t('login.error.authFailed')}
                </div>
                <div className="text-xs text-[var(--app-hint)]">
                    {t('login.telegram.openAppHint')}
                </div>
            </div>,
        )
    }

    return (
        <AppContextProvider value={{ api, token, baseUrl, transportOrigin: activeTransportOrigin, titleSuggestionAvailable, onAuthError: handleSseClosed }}>
            <VoiceProvider>
                {/* Every status source of the app, in one column of the page (`StatusStack`): strips and cards are
                    blocks of it, in priority order, and nothing floats over the routes any more. Each source keeps its
                    own visibility rule, so a source that is off leaves no block behind. */}
                <StatusStack
                    mode={statusStackMode}
                    slots={{
                        reconnecting: activeConnectionBanner !== null
                            ? (
                                <ReconnectingBanner
                                    isReconnecting
                                    message={activeConnectionBanner === 'auth-refresh'
                                        ? t('reconnecting.authRefreshFailed')
                                        : undefined}
                                    reason={activeConnectionBanner === 'auth-refresh'
                                        ? (connectionError?.diagnostic ?? (connectionError?.status ? `HTTP ${connectionError.status}` : null))
                                        : (!isOnline
                                            ? authConnectionMessage({}, false)
                                            : streamConnected ? sessionStreamDisconnectReason : connectionMessage ?? sseDisconnectReason)}
                                />
                            )
                            : null,
                        syncing: <SyncingBanner isSyncing={revealSyncing} />,
                        offline: (
                            <OfflineBanner
                                isHubConnected={globalSubscriptionId !== null}
                                isReconnecting={showReconnectingBanner}
                            />
                        ),
                        'voice-error': <VoiceErrorBanner />,
                        'runner-skew': <RunnerVersionSkewBanner />,
                        'pwa-update': <PwaUpdateBanner />,
                        // 2026-12-11 audit (B): the last block of the column, not a `fixed` layer over it.
                        toast: <ToastContainer />,
                    }}
                >
                    <Outlet />
                </StatusStack>
                <SessionActionErrorDialog />
                <InstallPrompt />
                {/* Settles cancelled sends of every session, also of a chat the user has left. */}
                <AbortedSendReconciler api={api} />
            </VoiceProvider>
        </AppContextProvider>
    )
}
