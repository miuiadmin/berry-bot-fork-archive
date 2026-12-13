import { useMemo, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AssistantRuntimeProvider } from '@assistant-ui/react'
import '../src/index.css'
import { HappyThread } from '../src/components/AssistantChat/HappyThread'
import { useHappyRuntime } from '../src/lib/assistant-runtime'
import { useMessages } from '../src/hooks/queries/useMessages'
import { useSessionTailFallback } from '../src/hooks/useSessionTailFallback'
import { getMessageWindowState, getTimelineView, ingestIncomingMessages } from '../src/lib/message-window-store'
import { queryKeys } from '../src/lib/query-keys'
import { normalizeDecryptedMessage } from '../src/chat/normalize'
import { reduceChatBlocks } from '../src/chat/reducer'
import { reconcileChatBlocks } from '../src/chat/reconcile'
import { buildVisibleChatBlocks } from '../src/chat/toolGroups'
import { I18nProvider } from '../src/lib/i18n-context'
import type { ChatBlock } from '../src/chat/types'
import type { ApiClient } from '../src/api/client'
import type { DecryptedMessage, Session } from '../src/types/api'

// Only the wire is simulated. The store, foreground ticker, React external
// store subscription, chat pipeline, runtime and scroll surface are real.
const id = 'timeline-connected'
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
const session = { id, active: true, thinking: true, agentState: null, metadata: { host: 'fixture', path: '/fixture' } } as Session
const stamp = (n: number) => 1700000000000 + n
const heavy = new URLSearchParams(location.search).has('heavy')
function row(n: number): DecryptedMessage {
    const body = heavy && n % 10 === 0
        ? 'Large output line with multiple words. '.repeat(1000)
        : n % 25 === 0 ? 'Variable height row. '.repeat(12) : 'Message'
    const text = `Timeline #${n}. ${body}`
    return { id: `m${n}`, seq: n, localId: null, createdAt: stamp(n), invokedAt: stamp(n),
        content: { role: 'user', content: { type: 'text', text } } }
}
let head = 2000
const before: number[] = []
const after: number[] = []
const api = {
    getHubSettings: async () => ({ sessionSummaryInChat: false }),
    getMachines: async () => ({ machines: [] }),
    async getMessages(_id: string, q: Parameters<ApiClient['getMessages']>[1] = {}) {
        const upper = Math.min(q.untilSeq ?? head, head)
        const limit = q.limit ?? 200
        const forward = q.afterSeq != null
        const end = forward ? Math.min(q.afterSeq! + limit, upper) : (q.beforeSeq ?? upper + 1) - 1
        const start = forward ? q.afterSeq! + 1 : Math.max(1, end - limit + 1)
        if (q.beforeSeq != null) {
            before.push(q.beforeSeq)
            if (before.length === 3) await new Promise(resolve => setTimeout(resolve, 2000))
        }
        if (q.afterSeq != null) after.push(q.afterSeq)
        return {
            messages: Array.from({ length: end - start + 1 }, (_, i) => row(start + i)),
            page: { direction: forward ? 'after' : q.beforeSeq == null ? 'latest' : 'before',
                limit, epoch: 1, reset: false, hasMore: forward ? end < upper : start > 1,
                nextBeforeAt: stamp(start), nextBeforeSeq: start, nextAfterAt: stamp(end), nextAfterSeq: end,
                snapshotHeadAt: stamp(upper), snapshotHeadSeq: upper }
        }
    }
} as unknown as ApiClient
client.setQueryData(queryKeys.session(id), { session })
const probe = {
    before, after,
    stream() { head = 2002; ingestIncomingMessages(id, [row(head)]) },
    finish() { head = 2003; client.setQueryData(queryKeys.session(id), { session: { ...session, thinking: false } }) },
    state() {
        const log = getMessageWindowState(id)
        const view = getTimelineView(id)
        return { first: view.messages[0]?.seq, last: view.messages.at(-1)?.seq, reading: view.viewMode,
            tail: log.messages.slice(-4).map(row => row.seq), tailLength: log.messages.length,
            canAdvance: view.hasMoreNewer, requiresReset: log.requiresLatestReset,
            complete: log.messages.length === 2003 && log.messages.every((m, i) => m.seq === i + 1),
            gapFilled: log.messages.some(row => row.seq === 2001), loading: log.isLoadingMore, warning: log.warning }
    }
}
declare global { interface Window { timeline: typeof probe } }
window.timeline = probe

function Thread() {
    const data = useMessages(api, id)
    useSessionTailFallback({ api, sessionId: id, queryClient: client, sseConnected: true })
    const last = useRef(new Map<string, ChatBlock>())
    const normalized = useMemo(() => data.messages.map(m => normalizeDecryptedMessage(m)).filter(m => m != null), [data.messages])
    const blocks = useMemo(() => {
        const current = reconcileChatBlocks(reduceChatBlocks(normalized, null, {}).blocks, last.current)
        last.current = current.byId
        return buildVisibleChatBlocks(current.blocks, { hasMoreMessages: data.hasMore })
    }, [normalized, data.hasMore])
    const runtime = useHappyRuntime({ session, blocks, messagesVersion: data.messagesVersion,
        historyVersion: data.historyVersion, isSending: false, onSendMessage() {}, onAbort: async () => {} })
    return <AssistantRuntimeProvider runtime={runtime}>
        <HappyThread api={api} session={session} sessionId={id} metadata={null} disabled={false}
            onRefresh={() => {}} onViewModeChange={data.setViewMode} isSyncingTail={data.isSyncingTail}
            messagesWarning={data.warning} loadStatus={data.loadStatus} hasMoreMessages={data.hasMore}
            hasMoreNewerMessages={data.hasMoreNewer} isLoadingMoreMessages={data.isLoadingMore}
            onLoadMore={data.loadMore} onLoadNewer={async anchor => (await data.loadNewer(anchor)).kind === 'caught-up'}
            onCancelLoadMore={data.cancelLoadMore} unseenCount={0} rawMessagesCount={data.messages.length}
            normalizedMessagesCount={normalized.length} messagesVersion={data.messagesVersion}
            historyVersion={data.historyVersion} forceScrollToken={0} outlineOpen={false} outlineItems={[]}
            onOutlineOpenChange={() => {}} />
    </AssistantRuntimeProvider>
}
createRoot(document.getElementById('root')!).render(<I18nProvider><QueryClientProvider client={client}>
    <Thread />
</QueryClientProvider></I18nProvider>)
