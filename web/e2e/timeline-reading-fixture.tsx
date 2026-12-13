import { useCallback, useMemo, useRef, useState } from 'react'
import ReactDOM from 'react-dom/client'
import { AssistantRuntimeProvider } from '@assistant-ui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '../src/index.css'
import type { ApiClient } from '../src/api/client'
import type { DecryptedMessage, Session } from '../src/types/api'
import { I18nProvider } from '../src/lib/i18n-context'
import { normalizeDecryptedMessage } from '../src/chat/normalize'
import { reduceChatBlocks } from '../src/chat/reducer'
import { reconcileChatBlocks } from '../src/chat/reconcile'
import { buildVisibleChatBlocks } from '../src/chat/toolGroups'
import { useHappyRuntime } from '../src/lib/assistant-runtime'
import { HappyThread } from '../src/components/AssistantChat/HappyThread'
import type { ChatBlock } from '../src/chat/types'
import type { OlderLoadOutcome } from '../src/lib/message-window-store'

// V3 Web M3 viewport fixture: drives the real HappyThread component, the
// real chat pipeline (normalize/reduce/reconcile/group) and the real scroll
// controller against a component-owned "trimmed window" — no hub, no
// message-window store. The window trims rows off BOTH ends exactly like
// the production bounded window does, so `hasMoreNewer` can describe an
// ordinary (non-search) history window.
//
// Modes (query param `mode`):
// - drift:    tail window; the test scrolls into history, then grows a row
//             ABOVE the reading position (async content arrival).
// - forward:  window 700..899 of 1200 — reaching the loaded bottom must page
//             forward instead of re-entering tail mode.
// - short:    5px rows, 20-row tail of 600 — a window shorter than the
//             viewport must auto-fill at most two extra pages.
//
// window.__probe exposes the request log, view-mode transitions, and DOM
// helpers (row lookup / growth / geometry) for the spec.

const SESSION_ID = 'timeline-reading-fixture'
const BASE_AT = 1_700_000_000_000

type Probe = {
    requests: Array<{ direction: 'before' | 'after'; cursor: number | null; at: number }>
    viewModeCalls: Array<{ mode: 'tail' | 'history'; at: number }>
    forwardLoads: number
    growRow: (seq: number, px: number) => boolean
    rowTop: (seq: number) => number | null
    readingRowSeq: () => number | null
    scrollTop: () => number
    scrollHeight: () => number
    scrollToBottom: () => void
    windowState: () => { lo: number; hi: number; total: number; hasMoreOlder: boolean; hasMoreNewer: boolean }
}

declare global {
    interface Window {
        __probe: Probe
    }
}

const params = new URLSearchParams(window.location.search)
const mode = params.get('mode') ?? 'drift'
const TOTAL = Number(params.get('total') ?? (mode === 'short' ? 600 : 1200))
const INITIAL_LO = Number(
    params.get('lo')
        ?? (mode === 'forward' ? 700 : mode === 'short' ? TOTAL - 20 : TOTAL - 200)
)
const OLDER_PAGE = Number(params.get('olderPage') ?? (mode === 'short' ? 20 : 200))
const NEWER_PAGE = Number(params.get('newerPage') ?? 200)
const LATENCY_MS = Number(params.get('latency') ?? 30)

if (mode === 'short') {
    // Deterministic short-window geometry: fixed 5px rows, no gaps.
    const style = document.createElement('style')
    style.textContent = [
        '.happy-thread-messages { gap: 0 !important; }',
        '.happy-thread-messages > * { height: 5px !important; min-height: 0 !important; padding: 0 !important; margin: 0 !important; overflow: hidden !important; }'
    ].join('\n')
    document.head.append(style)
}

function rowElements(): HTMLElement[] {
    const list = document.querySelector<HTMLElement>('.happy-thread-messages')
    if (!list) return []
    return Array.from(list.querySelectorAll<HTMLElement>(':scope > [id]'))
}

function locateRow(seq: number): HTMLElement | null {
    // The markdown pipeline trims the source text's trailing space, so match
    // on a word boundary instead of a literal "message <seq> " needle.
    const pattern = new RegExp(`Fixture message ${seq}([^0-9]|$)`)
    for (const row of rowElements()) {
        if (pattern.test(row.textContent ?? '')) return row
    }
    return null
}

function viewportElement(): HTMLElement | null {
    return document.querySelector<HTMLElement>('[data-hapi-thread-viewport="true"]')
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

window.__probe = {
    requests: [],
    viewModeCalls: [],
    forwardLoads: 0,
    growRow(seq, px) {
        const row = locateRow(seq)
        if (!row) return false
        // Content arriving late above the reader: an inserted block the
        // renderer did not know about when it laid the window out.
        const spacer = document.createElement('div')
        spacer.dataset.hapiGrowSpacer = '1'
        spacer.style.height = `${px}px`
        row.insertAdjacentElement('beforebegin', spacer)
        return true
    },
    rowTop(seq) {
        const row = locateRow(seq)
        const viewport = viewportElement()
        if (!row || !viewport) return null
        return row.getBoundingClientRect().top - viewport.getBoundingClientRect().top
    },
    readingRowSeq() {
        const viewport = viewportElement()
        if (!viewport) return null
        const viewportRect = viewport.getBoundingClientRect()
        for (const row of rowElements()) {
            const rect = row.getBoundingClientRect()
            if (rect.bottom > viewportRect.top && rect.top < viewportRect.bottom) {
                const match = /Fixture message (\d+)/.exec(row.textContent ?? '')
                return match ? Number(match[1]) : null
            }
        }
        return null
    },
    scrollTop() {
        return viewportElement()?.scrollTop ?? 0
    },
    scrollHeight() {
        return viewportElement()?.scrollHeight ?? 0
    },
    scrollToBottom() {
        const viewport = viewportElement()
        if (viewport) viewport.scrollTop = viewport.scrollHeight
    },
    windowState() {
        return {
            lo: 0,
            hi: 0,
            total: TOTAL,
            hasMoreOlder: false,
            hasMoreNewer: false
        }
    }
}

const fakeApi = {
    getHubSettings: async () => ({ sessionSummaryInChat: false }),
    getMachines: async () => ({ machines: [] }),
    getGeneratedImageBlob: async () => new Blob([''], { type: 'image/svg+xml' })
} as unknown as ApiClient

const fakeSession = {
    id: SESSION_ID,
    active: false,
    thinking: false,
    agentState: null,
    metadata: { path: '/tmp/fixture', host: 'fixture' }
} as unknown as Session

function fixtureMessage(seq: number): DecryptedMessage {
    return {
        id: `m-${seq}`,
        seq,
        localId: null,
        content: {
            role: 'user',
            content: { type: 'text', text: `Fixture message ${seq} ` }
        },
        createdAt: BASE_AT + seq,
        invokedAt: BASE_AT + seq
    } as DecryptedMessage
}

const allMessages: DecryptedMessage[] = Array.from({ length: TOTAL }, (_, index) => fixtureMessage(index + 1))

function FixtureThread() {
    const [windowBounds, setWindowBounds] = useState({
        lo: Math.max(1, INITIAL_LO),
        hi: Math.min(TOTAL, INITIAL_LO + (mode === 'short' ? 19 : 199))
    })
    const [versions, setVersions] = useState({ messages: 1, history: 1 })
    const [loadingOlder, setLoadingOlder] = useState(false)
    const boundsRef = useRef(windowBounds)
    boundsRef.current = windowBounds
    const versionsRef = useRef(versions)
    versionsRef.current = versions

    const onLoadMore = useCallback(async (onBeforeApply?: (historyVersion: number) => boolean): Promise<OlderLoadOutcome> => {
        const { lo } = boundsRef.current
        if (lo <= 1) return { kind: 'stopped', reason: 'exhausted' }
        window.__probe.requests.push({ direction: 'before', cursor: lo, at: Date.now() })
        setLoadingOlder(true)
        try {
            await delay(LATENCY_MS)
            const target = Math.max(1, lo - OLDER_PAGE)
            const nextHistoryVersion = versionsRef.current.history + 1
            if (onBeforeApply && !onBeforeApply(nextHistoryVersion)) {
                return { kind: 'stopped', reason: 'invalidated' }
            }
            setWindowBounds((previous) => ({ lo: target, hi: previous.hi }))
            setVersions((previous) => ({ messages: previous.messages + 1, history: nextHistoryVersion }))
            return {
                kind: 'applied',
                historyVersion: nextHistoryVersion,
                hasMore: target > 1,
                addedRenderableCount: Math.min(OLDER_PAGE, lo - target)
            }
        } finally {
            setLoadingOlder(false)
        }
    }, [])

    const onLoadNewer = useCallback(async (): Promise<boolean> => {
        const { hi } = boundsRef.current
        if (hi >= TOTAL) return true
        window.__probe.requests.push({ direction: 'after', cursor: hi, at: Date.now() })
        window.__probe.forwardLoads += 1
        await delay(LATENCY_MS)
        const target = Math.min(TOTAL, hi + NEWER_PAGE)
        setWindowBounds((previous) => ({ lo: previous.lo, hi: target }))
        setVersions((previous) => ({ messages: previous.messages + 1, history: previous.history + 1 }))
        return target >= TOTAL
    }, [])

    // Keep the probe's window state live for the spec.
    window.__probe.windowState = () => {
        const { lo, hi } = boundsRef.current
        return { lo, hi, total: TOTAL, hasMoreOlder: lo > 1, hasMoreNewer: hi < TOTAL }
    }

    const messages = useMemo(
        () => allMessages.slice(windowBounds.lo - 1, windowBounds.hi),
        [windowBounds]
    )

    const blocksByIdRef = useRef<Map<string, ChatBlock>>(new Map())
    const normalizedMessages = useMemo(() => {
        const normalized = []
        for (const message of messages) {
            const next = normalizeDecryptedMessage(message)
            if (next) normalized.push(next)
        }
        return normalized
    }, [messages])
    const reduced = useMemo(() => reduceChatBlocks(normalizedMessages, null, {}), [normalizedMessages])
    const reconciled = useMemo(
        () => reconcileChatBlocks(reduced.blocks, blocksByIdRef.current),
        [reduced.blocks]
    )
    blocksByIdRef.current = reconciled.byId
    const visibleBlocks = useMemo(
        () => buildVisibleChatBlocks(reconciled.blocks, { hasMoreMessages: windowBounds.lo > 1 }),
        [reconciled.blocks, windowBounds.lo]
    )

    const runtime = useHappyRuntime({
        session: fakeSession,
        blocks: visibleBlocks,
        messagesVersion: versions.messages,
        historyVersion: versions.history,
        isSending: false,
        onSendMessage: () => {},
        onAbort: async () => {}
    })

    return (
        <AssistantRuntimeProvider runtime={runtime}>
            <HappyThread
                api={fakeApi}
                session={fakeSession}
                sessionId={SESSION_ID}
                metadata={null}
                disabled={false}
                onRefresh={() => {}}
                onViewModeChange={(nextMode) => {
                    window.__probe.viewModeCalls.push({ mode: nextMode, at: Date.now() })
                }}
                isSyncingTail={false}
                messagesWarning={null}
                loadStatus="ready"
                hasMoreMessages={windowBounds.lo > 1}
                hasMoreNewerMessages={windowBounds.hi < TOTAL}
                isLoadingMoreMessages={loadingOlder}
                onLoadMore={onLoadMore}
                onLoadNewer={onLoadNewer}
                onCancelLoadMore={() => {}}
                unseenCount={0}
                rawMessagesCount={messages.length}
                normalizedMessagesCount={normalizedMessages.length}
                messagesVersion={versions.messages}
                historyVersion={versions.history}
                forceScrollToken={0}
                outlineOpen={false}
                outlineItems={[]}
                onOutlineOpenChange={() => {}}
            />
        </AssistantRuntimeProvider>
    )
}

const queryClient = new QueryClient({
    defaultOptions: {
        queries: { retry: false }
    }
})

ReactDOM.createRoot(document.getElementById('root')!).render(
    <I18nProvider>
        <QueryClientProvider client={queryClient}>
            <FixtureThread />
        </QueryClientProvider>
    </I18nProvider>
)
