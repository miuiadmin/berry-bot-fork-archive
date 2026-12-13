import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type LazyExoticComponent, type ComponentType } from 'react'
import { lazyWithRetry } from '@/lib/lazyWithRetry'
import { NativeAppPromoButton, NativeAppPromoSheet } from '@/components/NativeAppPromo'
import { useQueryClient } from '@tanstack/react-query'
import {
    Outlet,
    createRootRoute,
    createRoute,
    createRouter,
    redirect,
    useLocation,
    useMatchRoute,
    useNavigate,
    useParams,
    useRouter,
} from '@tanstack/react-router'
import { getScrollRestorationKey } from '@/lib/scrollRestorationKey'
import {
    getSessionListSelectionNavigation,
    isSessionSidebarHidden,
    PRESERVE_SESSION_SIDEBAR_SCROLL,
    shouldShowSessionSidebar,
} from '@/lib/sessionNavigation'
import { App } from '@/App'
import { useSessionListView } from '@/hooks/useSessionListView'
import { isSseDownFor, useSseConnected } from '@/lib/sseHealth'
import { useEagerSessionPrefetch } from '@/hooks/queries/useEagerSessionPrefetch'
import { useNetworkProfile } from '@/lib/networkProfile'
import { SessionList } from '@/components/SessionList'
import { SidebarShowButton } from '@/components/SidebarToggle'
import { LoadingState } from '@/components/LoadingState'
import { useAppContext } from '@/lib/app-context'
import { useAppGoBack } from '@/hooks/useAppGoBack'
import { isTelegramApp } from '@/hooks/useTelegram'
import { useSidebarResize } from '@/hooks/useSidebarResize'
import {
    SESSION_FILES_PANEL_RESIZE,
    SessionFilesPanelProvider,
    useSessionFilesPanelAvailable,
} from '@/components/SessionFilesPanel'
import { useMachines } from '@/hooks/queries/useMachines'
import { useMachineLabels } from '@/hooks/useMachineLabels'
import { useSession } from '@/hooks/queries/useSession'
import { useSessions } from '@/hooks/queries/useSessions'
import { queryKeys } from '@/lib/query-keys'
import { useToast } from '@/lib/toast-context'
import { useTranslation } from '@/lib/use-translation'
import { configureSessionReadState, observeSessionReadStates } from '@/lib/sessionLastSeen'
import { recordSessionEntry } from '@/chat/sessionVisitTelemetry'
import { prefetchSessionOpenPage } from '@/lib/sessionOpenPrefetch'
import { useSessionBrowserTitle } from '@/hooks/useSessionBrowserTitle'
import { getMergedSessionRedirectId, getSupersedingSessionId, prepareFollowSupersedingSession, shouldFollowSupersedingSession } from '@/routes/sessions/followSupersedingSession'
import { normalizeMessageSearchTarget } from '@/lib/messageSearchTarget'
import { setSharePendingTransfer } from '@/lib/sharePendingState'
import { deleteShareTransfer, parseShareSearch } from '@/lib/shareTransfer'

// ---------------------------------------------------------------------------
// Route-level code splitting: every non-list page loads as its own chunk so
// the sessions-list first paint only pays for the list surface. The chat
// surface (SessionPage + SessionChat + assistant-ui vendor) is the heaviest
// chunk and the most likely next navigation, so it is warmed during idle time
// right after the list renders (see SessionsPage's prefetch effect).
// ---------------------------------------------------------------------------
const SessionPage = lazyWithRetry(() => import('@/routes/sessions/SessionPage'))
const NewSession = lazyWithRetry(() => import('@/components/NewSession').then((m) => ({ default: m.NewSession })))
const WorkspaceBrowser = lazyWithRetry(() => import('@/components/WorkspaceBrowser').then((m) => ({ default: m.WorkspaceBrowser })))
const FilesPage = lazyWithRetry(() => import('@/routes/sessions/files'))
const FilePage = lazyWithRetry(() => import('@/routes/sessions/file'))
const TerminalPage = lazyWithRetry(() => import('@/routes/sessions/terminal'))
const SettingsLayout = lazyWithRetry(() => import('@/routes/settings/layout'))
const SettingsHubPage = lazyWithRetry(() => import('@/routes/settings'))
const SettingsGeneralPage = lazyWithRetry(() => import('@/routes/settings/general'))
const SettingsDisplayPage = lazyWithRetry(() => import('@/routes/settings/display'))
const SettingsChatPage = lazyWithRetry(() => import('@/routes/settings/chat'))
const SettingsShortcutsPage = lazyWithRetry(() => import('@/routes/settings/shortcuts'))
const SettingsVoicePage = lazyWithRetry(() => import('@/routes/settings/voice'))
const SettingsVoiceVoicesPage = lazyWithRetry(() => import('@/routes/settings/voice-voices'))
const SettingsVoiceAdvancedPage = lazyWithRetry(() => import('@/routes/settings/voice-advanced'))
const SettingsMachinesPage = lazyWithRetry(() => import('@/routes/settings/machines'))
const SettingsModelsPage = lazyWithRetry(() => import('@/routes/settings/models'))
const SettingsAboutPage = lazyWithRetry(() => import('@/routes/settings/about'))
const SettingsStoragePage = lazyWithRetry(() => import('@/routes/settings/storage'))
const SettingsUsagePage = lazyWithRetry(() => import('@/routes/settings/usage'))
const SharePage = lazyWithRetry(() => import('@/routes/share'))

function RouteFallback() {
    const { t } = useTranslation()
    return (
        <div className="flex-1 flex items-center justify-center p-4" role="status">
            <LoadingState label={t('loading')} className="text-sm" />
        </div>
    )
}

function lazyRoute(Component: LazyExoticComponent<ComponentType>) {
    return function LazyRoute() {
        return (
            <Suspense fallback={<RouteFallback />}>
                <Component />
            </Suspense>
        )
    }
}


/**
 * The shell's own landmark ids: the skip link points at the main pane, and the
 * main pane carries the id so a hash link (or a screen reader's landmark list)
 * can reach it without walking the session list again.
 */
export const SESSION_MAIN_ID = 'session-main'

/**
 * First tab stop on every page: hidden until focused, then a real button-shaped
 * link over the content. Keyboard users get past the session list (which can
 * hold hundreds of rows) in one keystroke, and the pane it lands on is the
 * focusable `<main>` itself rather than a scroll anchor.
 */
function SkipToContentLink(props: { targetId: string; label: string }) {
    return (
        <a
            href={`#${props.targetId}`}
            data-testid="skip-to-content"
            className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded-md focus:border focus:border-[var(--app-border)] focus:bg-[var(--app-bg)] focus:px-3 focus:py-2 focus:text-sm focus:text-[var(--app-fg)] focus:shadow"
            onClick={(event) => {
                const target = document.getElementById(props.targetId)
                if (!target) return
                event.preventDefault()
                target.focus()
                target.scrollIntoView?.({ block: 'start' })
            }}
        >
            {props.label}
        </a>
    )
}

function BackIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <polyline points="15 18 9 12 15 6" />
        </svg>
    )
}

function FolderOpenIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
        </svg>
    )
}

function SettingsIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
    )
}

export function SessionsPage() {
    const { api, baseUrl, titleSuggestionAvailable = false } = useAppContext()
    const navigate = useNavigate()
    const router = useRouter()
    const pathname = useLocation({ select: location => location.pathname })
    const matchRoute = useMatchRoute()
    const { t } = useTranslation()
    const { addToast } = useToast()
    const { view: sessionListView } = useSessionListView()
    const networkProfile = useNetworkProfile()
    const sseConnected = useSseConnected()
    // Eager polling kicks in when: user opted in (eagerLoading/baselineMode)
    // OR the SSE has been dark for 30s (auto-fallback: the spinner must be
    // trustworthy even when the user never touched the settings toggle).
    const sseFallbackPolling = !sseConnected && isSseDownFor(30_000)
    const eagerLoading = sessionListView.eagerLoading || sessionListView.baselineMode || sseFallbackPolling
    // While SSE is live the poll is only a fallback floor: patches land
    // sub-second, so the active-session fast cadence never kicks in.
    const { sessions, isLoading, error, refetch } = useSessions(api, { eagerInterval: eagerLoading, sseConnected })
    const [initializedHub, setInitializedHub] = useState<string | null>(null)
    const { machines } = useMachines(api, true)
    const handleRefresh = useCallback(() => {
        return (async () => {
            try {
                await refetch()
            } catch (error) {
                addToast({
                    title: t('sessions.refresh.failed.title'),
                    body: error instanceof Error ? error.message : t('dialog.error.default'),
                    sessionId: '',
                    url: ''
                })
            }
        })()
    }, [addToast, refetch, t])

    const machineLabelsById = useMachineLabels(machines)
    const machinesById = useMemo(() => {
        const byId: Record<string, typeof machines[number]> = {}
        for (const machine of machines) {
            byId[machine.id] = machine
        }
        return byId
    }, [machines])
    // Workspace browsing is opt-in per runner (`--workspace-root`); only show
    // browse affordances when at least one machine reported roots.
    const canBrowse = useMemo(
        () => machines.some(m => (m.metadata?.workspaceRoots?.length ?? 0) > 0),
        [machines]
    )
    const sessionMatch = matchRoute({ to: '/sessions/$sessionId', fuzzy: true })
    const selectedSessionId = sessionMatch && sessionMatch.sessionId !== 'new' ? sessionMatch.sessionId : null
    // An outage may accelerate list polling. It must not implicitly opt the user into downloading other chats.
    useEagerSessionPrefetch(api, sessions, sessionListView.eagerLoading, sessionListView.baselineMode, sseConnected, selectedSessionId)
    const selectedSession = useMemo(
        () => selectedSessionId ? sessions.find((session) => session.id === selectedSessionId) ?? null : null,
        [selectedSessionId, sessions]
    )
    const readStateScope = api?.getReadStateScope()
    // Warm the chat + new-session chunks once the list has painted: clicking
    // into a session is the primary navigation and must not pay a cold chunk
    // round-trip on the first click. Route-level splitting keeps these out of
    // the entry bundle; this idle prefetch keeps them instant to open.
    // Under save-data, skip speculative chunk warmup to preserve user bandwidth.
    useEffect(() => {
        if (networkProfile === 'save-data') return
        const warm = () => {
            void import('@/routes/sessions/SessionPage').catch(() => {})
            void import('@/components/SessionChat').catch(() => {})
            void import('@/components/NewSession').catch(() => {})
        }
        if (typeof window.requestIdleCallback === 'function') {
            const handle = window.requestIdleCallback(warm, { timeout: 3000 })
            return () => window.cancelIdleCallback(handle)
        }
        const timer = window.setTimeout(warm, 300)
        return () => window.clearTimeout(timer)
    }, [networkProfile])
    useEffect(() => {
        const scope = readStateScope
        if (!api || !scope) return
        return configureSessionReadState(scope, (id, request) => {
            if (api.getReadStateScope() !== scope) return Promise.reject(new Error('Read-state identity changed'))
            return api.updateSessionReadState(id, request)
        })
    }, [api, readStateScope])
    useEffect(() => {
        if (isLoading || error) {
            return
        }
        observeSessionReadStates(sessions)
        setInitializedHub(baseUrl)
    }, [baseUrl, error, isLoading, sessions])
    const isSessionsIndex = pathname === '/sessions' || pathname === '/sessions/'
    const sidebarSearch = useLocation({ select: location => location.search })
    const [isSidebarVisible, setIsSidebarVisible] = useState(
        () => shouldShowSessionSidebar(pathname, sidebarSearch)
    )
    useEffect(() => {
        if (isSessionsIndex) {
            setIsSidebarVisible(true)
        } else if (!shouldShowSessionSidebar(pathname, sidebarSearch)) {
            setIsSidebarVisible(false)
        }
    }, [isSessionsIndex, pathname, sidebarSearch])
    const sidebarHidden = !isSidebarVisible
    const shouldShowSidebar = isSessionsIndex || isSidebarVisible
    useEffect(() => {
        // Child routes and in-session actions can navigate without carrying
        // the parent session search state. Keep the chat-focused URL explicit
        // while this layout remains hidden so reloads do not restore the rail.
        if (isSessionsIndex || !sidebarHidden) return
        const { pathname: currentPathname, search, hash, state } = router.history.location
        const searchParams = new URLSearchParams(search)
        if (searchParams.get('sidebar') === 'hidden') return
        searchParams.set('sidebar', 'hidden')
        router.history.replace(
            `${currentPathname}?${searchParams.toString()}${hash}`,
            state,
        )
    }, [isSessionsIndex, pathname, router, sidebarHidden, sidebarSearch])
    const sidebar = useSidebarResize()
    const handleSelectSession = useCallback((
        sessionId: string,
        targetMessageId?: string,
        targetMessageQuery?: string,
        pendingRequestId?: string
    ) => {
        // Observation only (session_open entry): record WHY this navigation
        // selects the session — a pending permission request, a content-search
        // hit (carrying its target message), or a plain list click. Consumed
        // one-shot by the SessionPage visit effect.
        try {
            recordSessionEntry(
                sessionId,
                pendingRequestId ? 'permission-jump' : targetMessageId ? 'search-hit' : 'list-click',
                targetMessageId
            )
        } catch {
            // fail-silent
        }
        // Start the session's first page now: the session page asks for it
        // only once it has rendered the rows it already holds. (A search hit
        // opens on one message and loads a context page instead.)
        if (api && !targetMessageId) {
            prefetchSessionOpenPage(api, sessionId)
        }
        if (pendingRequestId) {
            navigate({
                to: '/sessions/$sessionId',
                params: { sessionId },
                search: {
                    ...(isSessionSidebarHidden(sidebarSearch) ? { sidebar: 'hidden' as const } : {}),
                    pendingRequestId,
                },
                ...PRESERVE_SESSION_SIDEBAR_SCROLL,
            })
            return
        }

        // A content-search hit carries the message it matched, so the session
        // opens on that message rather than the tail.
        if (targetMessageId) {
            navigate({
                to: '/sessions/$sessionId',
                params: { sessionId },
                search: {
                    ...(isSessionSidebarHidden(sidebarSearch) ? { sidebar: 'hidden' as const } : {}),
                    messageId: targetMessageId,
                    ...(targetMessageQuery ? { messageQuery: targetMessageQuery } : {})
                },
                ...PRESERVE_SESSION_SIDEBAR_SCROLL,
            })
            return
        }
        navigate(getSessionListSelectionNavigation(
            sessionId,
            isSessionSidebarHidden(sidebarSearch) ? { sidebar: 'hidden' } : undefined,
        ))
    }, [api, navigate, sidebarSearch])
    const handleNewSessionInDirectory = useCallback((args: { machineId: string | null; directory: string }) => {
        navigate({
            to: '/sessions/new',
            search: args.machineId
                ? { directory: args.directory, machineId: args.machineId }
                : { directory: args.directory },
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate])
    const showSidebar = useCallback(() => {
        if (!sidebarHidden) return
        setIsSidebarVisible(true)
        const { pathname: currentPathname, search, hash, state } = router.history.location
        const searchParams = new URLSearchParams(search)
        searchParams.delete('sidebar')
        const nextSearch = searchParams.toString()
        const nextHref = `${currentPathname}${nextSearch ? `?${nextSearch}` : ''}${hash}`
        router.history.replace(nextHref, state)
    }, [router, setIsSidebarVisible, sidebarHidden])

    return (
        <>
            <div className="flex h-full min-h-0">
            <SkipToContentLink targetId={SESSION_MAIN_ID} label={t('a11y.skipToContent')} />
            <nav
                // min-w-0: without it, shrink-0 toolbar icons inflate the flex
                // item's min-content past --sidebar-w and the shed never sees a
                // tight budget (#2039 desktop overflow past the split).
                aria-label={t('a11y.nav.sessions')}
                className={`${shouldShowSidebar ? (isSessionsIndex ? 'flex' : 'hidden split:flex') : 'hidden'} min-w-0 w-full shrink-0 flex-col bg-[var(--app-bg)]`}
                style={{ '--sidebar-w': `${sidebar.width}px` } as React.CSSProperties}
            >
                <div className="flex min-h-0 flex-1 flex-col pt-[var(--route-safe-area-top,env(safe-area-inset-top))]">
                    {error ? (
                        <div className="mx-auto w-full max-w-content px-3 py-2">
                            <div className="text-sm text-red-600">{error}</div>
                        </div>
                    ) : null}
                    <SessionList
                        key={initializedHub === baseUrl ? 'last-seen-ready' : 'last-seen-pending'}
                        sessions={sessions}
                        selectedSessionId={selectedSessionId}
                        onSelect={handleSelectSession}
                        onNewSession={() => navigate({
                            to: '/sessions/new',
                            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
                        })}
                        onNewSessionInDirectory={handleNewSessionInDirectory}
                        onBrowse={canBrowse ? () => navigate({ to: '/browse' }) : undefined}
                        onRefresh={handleRefresh}
                        isLoading={isLoading}
                        // Keep ranks: new 4, sort and filter 5, settings 6,
                        // mark-all 7, browse 8. Higher sheds into More first (#2039).
                        renderHeader
                        toolbarExtras={[
                            ...(canBrowse ? [{
                                id: 'browse',
                                keep: 8,
                                node: (
                                    <button
                                        type="button"
                                        onClick={() => navigate({ to: '/browse' })}
                                        className="p-1.5 rounded-full text-[var(--app-hint)] hover:text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] transition-colors"
                                        title={t('browse.nav')}
                                    >
                                        <FolderOpenIcon className="h-5 w-5" />
                                    </button>
                                )
                            }] : []),
                            {
                                id: 'settings',
                                keep: 6,
                                node: (
                                    <button
                                        type="button"
                                        onClick={() => navigate({ to: '/settings' })}
                                        className="p-1.5 rounded-full text-[var(--app-hint)] hover:text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] transition-colors"
                                        title={t('settings.title')}
                                    >
                                        <SettingsIcon className="h-5 w-5" />
                                    </button>
                                )
                            }
                        ]}
                        api={api}
                        titleSuggestionAvailable={titleSuggestionAvailable}
                        machineLabelsById={machineLabelsById}
                        machinesById={machinesById}
                    />
                </div>
            </nav>

            {shouldShowSidebar ? (
                <div
                    className="sidebar-resize-handle hidden split:block shrink-0"
                    data-dragging={sidebar.isDragging || undefined}
                    {...sidebar.separatorProps}
                    aria-label={t('sessions.sidebar.resize')}
                    onPointerDown={sidebar.onPointerDown}
                    onKeyDown={sidebar.onKeyDown}
                />
            ) : null}

            <main
                id={SESSION_MAIN_ID}
                tabIndex={-1}
                className={`${isSessionsIndex ? 'hidden split:flex' : 'flex'} relative min-w-0 flex-1 flex-col bg-[var(--app-bg)] outline-none`}
            >
                {isSessionsIndex ? (
                    <div className="absolute right-3 top-[calc(var(--route-safe-area-top,env(safe-area-inset-top))+0.75rem)] z-10 hidden split:block">
                        <NativeAppPromoButton />
                    </div>
                ) : null}
                {!shouldShowSidebar ? (
                    <SidebarShowButton
                        showLabel={t('session.sidebar.show')}
                        onShow={showSidebar}
                    />
                ) : null}
                <div className="flex-1 min-h-0">
                    <Outlet />
                </div>
            </main>
            </div>
            <NativeAppPromoSheet enabled={isSessionsIndex} />
        </>
    )
}

/**
 * The wide layout's right-hand pane on `/sessions`: the session list is a rail,
 * so the shell has always painted nothing here. Say what the pane is for and
 * give the two ways out of it, rather than leaving a blank half-screen.
 * Narrow viewports never see this (the shell hides the pane below `split`).
 */
export function SessionsIndexPage() {
    const { t } = useTranslation()
    const navigate = useNavigate()
    return (
        <div className="flex h-full min-h-0 flex-col items-center justify-center gap-2 px-6 py-10 text-center">
            <h1 className="text-lg font-semibold text-[var(--app-fg)]">{t('sessions.index.title')}</h1>
            <p className="max-w-sm text-sm text-[var(--app-hint)]">{t('sessions.index.hint')}</p>
            <div className="mt-2 flex items-center gap-2">
                <button
                    type="button"
                    onClick={() => navigate({ to: '/sessions/new', ...PRESERVE_SESSION_SIDEBAR_SCROLL })}
                    className="rounded-lg bg-[var(--app-button)] px-4 py-1.5 text-sm font-medium text-[var(--app-button-text)] transition-opacity hover:opacity-90"
                >
                    {t('sessions.index.newSession')}
                </button>
                <button
                    type="button"
                    onClick={() => navigate({ to: '/browse' })}
                    className="rounded-lg border border-[var(--app-border)] px-4 py-1.5 text-sm text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)]"
                >
                    {t('sessions.index.browse')}
                </button>
            </div>
        </div>
    )
}

function SessionDetailRoute() {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const pathname = useLocation({ select: location => location.pathname })
    const { sessionId } = useParams({ from: '/sessions/$sessionId' })
    const navigate = useNavigate()
    const { session, notFound: sessionNotFound } = useSession(api, sessionId)
    useSessionBrowserTitle(session)
    const basePath = `/sessions/${sessionId}`
    const isChat = pathname === basePath || pathname === `${basePath}/`
    const filesPanelAvailable = useSessionFilesPanelAvailable()
    const filesPanel = useSidebarResize(SESSION_FILES_PANEL_RESIZE)
    const closeFilesPanel = useCallback(() => {
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId },
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, sessionId])
    const chatFilesPanelState = useMemo(() => ({
        open: !isChat,
        inPanel: false,
        close: closeFilesPanel,
    }), [closeFilesPanel, isChat])
    const panelFilesPanelState = useMemo(() => ({
        open: true,
        inPanel: true,
        close: closeFilesPanel,
    }), [closeFilesPanel])
    const supersedingSessionId = getSupersedingSessionId(sessionId, session?.metadata)
    const observedSessionRef = useRef<{
        sessionId: string
        supersedingSessionId: string | null
    } | null>(null)

    useEffect(() => {
        if (!session) {
            return
        }
        const shouldFollow = shouldFollowSupersedingSession(
            observedSessionRef.current,
            sessionId,
            session.metadata
        )
        observedSessionRef.current = { sessionId, supersedingSessionId }
        if (!shouldFollow || !supersedingSessionId) return
        prepareFollowSupersedingSession(sessionId, supersedingSessionId)
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId: supersedingSessionId },
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, session, sessionId, supersedingSessionId])

    // A merged-away id resolves to the surviving session on the hub; move the
    // URL there so SSE updates (keyed by the live id) reach this view.
    const mergedRedirectId = getMergedSessionRedirectId(sessionId, session)
    useEffect(() => {
        if (!mergedRedirectId) return
        prepareFollowSupersedingSession(sessionId, mergedRedirectId)
        navigate({
            to: '/sessions/$sessionId',
            params: { sessionId: mergedRedirectId },
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, mergedRedirectId, sessionId])

    useEffect(() => {
        if (!sessionNotFound) {
            return
        }
        navigate({
            to: '/sessions',
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, sessionNotFound, sessionId])

    if (mergedRedirectId) {
        return (
            <div className="flex-1 flex items-center justify-center p-4">
                <LoadingState label={t('session.opening')} className="text-sm" />
            </div>
        )
    }

    if (sessionNotFound) {
        return (
            <div className="flex-1 flex items-center justify-center p-4">
                <LoadingState label={t('session.notFoundReturning')} className="text-sm" />
            </div>
        )
    }

    const isFilesPanelRoute = pathname === `${basePath}/files`
        || pathname === `${basePath}/files/`
        || pathname === `${basePath}/file`
        || pathname === `${basePath}/file/`
    const filesPanelOpen = filesPanelAvailable && isFilesPanelRoute

    // Narrow viewports (and the terminal route) keep the full-pane behavior.
    if (!isChat && !filesPanelOpen) {
        return <Outlet />
    }

    // Keep SessionPage at the same tree position whether or not the files panel
    // is open so toggling the panel doesn't remount the chat (scroll, composer).
    return (
        <div className="flex h-full min-h-0">
            <SessionFilesPanelProvider value={chatFilesPanelState}>
                <div className="flex min-w-0 flex-1 flex-col">
                    <Suspense fallback={<RouteFallback />}>
                        <SessionPage />
                    </Suspense>
                </div>
            </SessionFilesPanelProvider>
            {filesPanelOpen ? (
                <>
                    <div
                        className="sidebar-resize-handle shrink-0"
                        data-dragging={filesPanel.isDragging || undefined}
                        {...filesPanel.separatorProps}
                        aria-label={t('session.files.resize')}
                        onPointerDown={filesPanel.onPointerDown}
                        onKeyDown={filesPanel.onKeyDown}
                    />
                    <SessionFilesPanelProvider value={panelFilesPanelState}>
                        <aside
                            className="flex min-w-0 shrink-0 flex-col bg-[var(--app-bg)]"
                            style={{ width: `min(${filesPanel.width}px, calc(100% - 424px))` }}
                            data-session-files-panel="true"
                        >
                            <Outlet />
                        </aside>
                    </SessionFilesPanelProvider>
                </>
            ) : null}
        </div>
    )
}

function NewSessionPage() {
    const { api } = useAppContext()
    const navigate = useNavigate()
    const goBack = useAppGoBack()
    const queryClient = useQueryClient()
    const { machines, isLoading: machinesLoading, error: machinesError } = useMachines(api, true)
    const { t } = useTranslation()
    const { directory: initialDirectory, machineId: initialMachineId, shareTransferId } = newSessionRoute.useSearch()

    const handleCancel = useCallback(() => {
        if (shareTransferId) {
            void deleteShareTransfer(shareTransferId)
        }
        navigate({
            to: '/sessions',
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
    }, [navigate, shareTransferId])

    const handleSuccess = useCallback((sessionId: string) => {
        if (shareTransferId) {
            setSharePendingTransfer(shareTransferId, sessionId)
        }
        void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
        // Replace current page with /sessions to clear spawn flow from history
        navigate({
            to: '/sessions',
            replace: true,
            ...PRESERVE_SESSION_SIDEBAR_SCROLL,
        })
        // Then navigate to new session
        requestAnimationFrame(() => {
            navigate({
                to: '/sessions/$sessionId',
                params: { sessionId },
                ...PRESERVE_SESSION_SIDEBAR_SCROLL,
            })
        })
    }, [navigate, queryClient, shareTransferId])

    const handleChooseFolder = useCallback((args: { machineId: string | null; directory: string }) => {
        // Forward the currently-selected machine so /browse opens scoped to
        // it rather than falling back to `hapi:lastMachineId`, which can
        // disagree if the user changed machines without yet creating a
        // session. Preserve shareTransferId so a share-target spawn that
        // detours through /browse still seeds the composer after success.
        const search: { machineId?: string; shareTransferId?: string } = {}
        if (args.machineId) search.machineId = args.machineId
        if (shareTransferId) search.shareTransferId = shareTransferId
        navigate({ to: '/browse', search })
    }, [navigate, shareTransferId])

    return (
        <div className="flex h-full min-h-0 flex-col">
            <div className="flex items-center gap-2 border-b border-[var(--app-border)] bg-[var(--app-bg)] p-3 pt-[calc(0.75rem+var(--route-safe-area-top,env(safe-area-inset-top)))]">
                {!isTelegramApp() && (
                    <button
                        type="button"
                        onClick={goBack}
                        className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]"
                    >
                        <BackIcon />
                    </button>
                )}
                <h1 className="flex-1 truncate font-semibold">{t('newSession.title')}</h1>
            </div>

            <div
                className="app-scroll-y flex-1 min-h-0"
                style={{ paddingBottom: 'calc(var(--app-floating-bottom-offset, 0px) + env(safe-area-inset-bottom))' }}
            >
                {machinesError ? (
                    <div className="p-3 text-sm text-red-600">
                        {machinesError}
                    </div>
                ) : null}

                <Suspense fallback={<RouteFallback />}>
                    <NewSession
                        api={api}
                        machines={machines}
                        isLoading={machinesLoading}
                        onCancel={handleCancel}
                        onSuccess={handleSuccess}
                        onChooseFolder={handleChooseFolder}
                        initialDirectory={initialDirectory}
                        initialMachineId={initialMachineId}
                    />
                </Suspense>
            </div>
        </div>
    )
}

function BrowsePage() {
    const { api } = useAppContext()
    const navigate = useNavigate()
    const goBack = useAppGoBack()
    const { machines, isLoading: machinesLoading } = useMachines(api, true)
    const { t } = useTranslation()
    const { machineId: initialMachineId, shareTransferId } = browseRoute.useSearch()

    const handleStartSession = useCallback((machineId: string, directory: string) => {
        navigate({
            to: '/sessions/new',
            search: shareTransferId
                ? { directory, machineId, shareTransferId }
                : { directory, machineId }
        })
    }, [navigate, shareTransferId])

    return (
        <div className="flex h-full min-h-0 flex-col">
            <div className="flex items-center gap-2 border-b border-[var(--app-border)] bg-[var(--app-bg)] p-3 pt-[calc(0.75rem+var(--route-safe-area-top,env(safe-area-inset-top)))]">
                {!isTelegramApp() && (
                    <button
                        type="button"
                        onClick={goBack}
                        className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]"
                    >
                        <BackIcon />
                    </button>
                )}
                <h1 className="flex-1 truncate font-semibold">{t('browse.title')}</h1>
            </div>

            <div className="flex-1 min-h-0">
                <Suspense fallback={<RouteFallback />}>
                    <WorkspaceBrowser
                        api={api}
                        machines={machines}
                        machinesLoading={machinesLoading}
                        onStartSession={handleStartSession}
                        initialMachineId={initialMachineId}
                    />
                </Suspense>
            </div>
        </div>
    )
}

const rootRoute = createRootRoute({
    component: App,
})

const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    // Redirect while the route loads, not from a one-shot <Navigate> render:
    // a direct link like `/?token=...` strips its sign-in params with a history
    // replace that can race the index redirect. If the router settled on `/`
    // after that race, the already-fired <Navigate> rendered nothing and the
    // app stayed blank under a `/sessions` address bar. Keep the search so the
    // sign-in params survive until auth has read and cleared them.
    beforeLoad: ({ search }) => {
        throw redirect({ to: '/sessions', search, replace: true })
    },
})

const sessionsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/sessions',
    component: SessionsPage,
})

const sessionsIndexRoute = createRoute({
    getParentRoute: () => sessionsRoute,
    path: '/',
    component: SessionsIndexPage,
})

const sessionDetailRoute = createRoute({
    getParentRoute: () => sessionsRoute,
    path: '$sessionId',
    validateSearch: (search: Record<string, unknown>): { outline?: boolean; sidebar?: 'hidden'; messageId?: string; messageQuery?: string; pendingRequestId?: string } => {
        const outline = search.outline === true || search.outline === 'true'
        const sidebar = search.sidebar === 'hidden' ? 'hidden' : undefined
        const messageTarget = normalizeMessageSearchTarget(search.messageId, search.messageQuery)
        const pendingRequestId = typeof search.pendingRequestId === 'string' && search.pendingRequestId.trim()
            ? search.pendingRequestId.trim()
            : undefined
        return {
            ...(outline ? { outline: true } : {}),
            ...(sidebar ? { sidebar } : {}),
            ...messageTarget,
            ...(pendingRequestId ? { pendingRequestId } : {}),
        }
    },
    component: SessionDetailRoute,
})

const sessionFilesRoute = createRoute({
    getParentRoute: () => sessionDetailRoute,
    path: 'files',
    validateSearch: (search: Record<string, unknown>): { tab?: 'changes' | 'directories'; query?: string } => {
        const tabValue = typeof search.tab === 'string' ? search.tab : undefined
        const tab = tabValue === 'directories'
            ? 'directories'
            : tabValue === 'changes'
                ? 'changes'
                : undefined
        const query = typeof search.query === 'string' && search.query.length > 0
            ? search.query
            : undefined

        return {
            ...(tab ? { tab } : {}),
            ...(query ? { query } : {}),
        }
    },
    component: lazyRoute(FilesPage),
})

const sessionTerminalRoute = createRoute({
    getParentRoute: () => sessionDetailRoute,
    path: 'terminal',
    component: lazyRoute(TerminalPage),
})

type SessionFileSearch = {
    path: string
    staged?: boolean
    tab?: 'changes' | 'directories'
    query?: string
    origin?: 'chat'
}

const sessionFileRoute = createRoute({
    getParentRoute: () => sessionDetailRoute,
    path: 'file',
    validateSearch: (search: Record<string, unknown>): SessionFileSearch => {
        const path = typeof search.path === 'string' ? search.path : ''
        const staged = search.staged === true || search.staged === 'true'
            ? true
            : search.staged === false || search.staged === 'false'
                ? false
                : undefined

        const tabValue = typeof search.tab === 'string' ? search.tab : undefined
        const tab = tabValue === 'directories'
            ? 'directories'
            : tabValue === 'changes'
                ? 'changes'
                : undefined
        const query = typeof search.query === 'string' && search.query.length > 0
            ? search.query
            : undefined
        const origin = search.origin === 'chat' ? 'chat' : undefined

        const result: SessionFileSearch = { path }
        if (staged !== undefined) {
            result.staged = staged
        }
        if (tab !== undefined) {
            result.tab = tab
        }
        if (query !== undefined) {
            result.query = query
        }
        if (origin !== undefined) {
            result.origin = origin
        }
        return result
    },
    component: lazyRoute(FilePage),
})

type NewSessionSearch = {
    directory?: string
    machineId?: string
    shareTransferId?: string
}

const newSessionRoute = createRoute({
    getParentRoute: () => sessionsRoute,
    path: 'new',
    validateSearch: (search: Record<string, unknown>): NewSessionSearch => {
        const result: NewSessionSearch = {}
        if (typeof search.directory === 'string' && search.directory) {
            result.directory = search.directory
        }
        if (typeof search.machineId === 'string' && search.machineId) {
            result.machineId = search.machineId
        }
        if (typeof search.shareTransferId === 'string' && search.shareTransferId) {
            result.shareTransferId = search.shareTransferId
        }
        return result
    },
    component: NewSessionPage,
})

const browseRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/browse',
    validateSearch: (search: Record<string, unknown>): { machineId?: string; shareTransferId?: string } => {
        const result: { machineId?: string; shareTransferId?: string } = {}
        if (typeof search.machineId === 'string' && search.machineId) {
            result.machineId = search.machineId
        }
        if (typeof search.shareTransferId === 'string' && search.shareTransferId) {
            result.shareTransferId = search.shareTransferId
        }
        return result
    },
    component: BrowsePage,
})

const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings',
    component: lazyRoute(SettingsLayout),
})

const settingsIndexRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: '/',
    component: lazyRoute(SettingsHubPage),
})

const settingsGeneralRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'general',
    component: lazyRoute(SettingsGeneralPage),
})

const settingsDisplayRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'display',
    component: lazyRoute(SettingsDisplayPage),
})

const settingsChatRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'chat',
    component: lazyRoute(SettingsChatPage),
})

const settingsShortcutsRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'shortcuts',
    component: lazyRoute(SettingsShortcutsPage),
})

const settingsVoiceRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'voice',
    component: lazyRoute(SettingsVoicePage),
})

const settingsVoiceVoicesRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'voice/voices',
    component: lazyRoute(SettingsVoiceVoicesPage),
})

const settingsVoiceAdvancedRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'voice/advanced',
    component: lazyRoute(SettingsVoiceAdvancedPage),
})

const settingsMachinesRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'machines',
    component: lazyRoute(SettingsMachinesPage),
})

const settingsAboutRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'about',
    component: lazyRoute(SettingsAboutPage),
})

const settingsStorageRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'storage',
    component: lazyRoute(SettingsStoragePage),
})

const settingsModelsRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'models',
    component: lazyRoute(SettingsModelsPage),
})

// The page that used to be here (a model configuration pushed from the hub to each machine) is gone;
// the model settings are the one place. An old link lands there.
const settingsModelsAdvancedRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'models/advanced',
    beforeLoad: () => {
        throw redirect({ to: '/settings/models', replace: true })
    },
})

const settingsUsageRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'usage',
    component: lazyRoute(SettingsUsagePage),
})

// Web Share Target landing route. Service worker (`web/src/sw.ts`)
// intercepts the manifest's `POST /share` and 303-redirects here with an
// IDB transfer id. `error=ingest` is set when the SW failed to write IDB.
// Native / deep-link clients open `/share#url=&text=&title=` (fragment, not
// query) so shared content is never part of the HTTP request line.
const shareRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/share',
    validateSearch: (search: Record<string, unknown>) => parseShareSearch(search),
    component: lazyRoute(SharePage),
})

export const routeTree = rootRoute.addChildren([
    indexRoute,
    sessionsRoute.addChildren([
        sessionsIndexRoute,
        newSessionRoute,
        sessionDetailRoute.addChildren([
            sessionTerminalRoute,
            sessionFilesRoute,
            sessionFileRoute,
        ]),
    ]),
    browseRoute,
    settingsRoute.addChildren([
        settingsIndexRoute,
        settingsGeneralRoute,
        settingsDisplayRoute,
        settingsChatRoute,
        settingsShortcutsRoute,
        settingsVoiceRoute,
        settingsVoiceVoicesRoute,
        settingsVoiceAdvancedRoute,
        settingsMachinesRoute,
        settingsModelsRoute,
        settingsModelsAdvancedRoute,
        settingsStorageRoute,
        settingsUsageRoute,
        settingsAboutRoute,
    ]),
    shareRoute,
])

type RouterHistory = Parameters<typeof createRouter>[0]['history']

function normalizeRouterBasepath(baseUrl: string): string {
    const normalized = baseUrl.replace(/\/+$/, '')
    return normalized || '/'
}

export function createAppRouter(history?: RouterHistory, basepath = normalizeRouterBasepath(import.meta.env.BASE_URL)) {
    return createRouter({
        routeTree,
        history,
        basepath,
        scrollRestoration: true,
        getScrollRestorationKey,
    })
}

export type AppRouter = ReturnType<typeof createAppRouter>

declare module '@tanstack/react-router' {
    interface Register {
        router: AppRouter
    }
}
