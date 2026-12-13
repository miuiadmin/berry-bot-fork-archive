import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ApiClient } from '../src/api/client'
import { useEagerSessionPrefetch } from '../src/hooks/queries/useEagerSessionPrefetch'
import { queryKeys } from '../src/lib/query-keys'
import { prefetchSessionOpenPage } from '../src/lib/sessionOpenPrefetch'
import { getActiveOfflineCacheScope, setActiveOfflineCacheScope } from '../src/lib/offlineCache'
import { listTimeline, warmScope } from '../src/lib/timelineCache'
import type { SessionSummary } from '../src/types/api'

// Production hook, prefetch handoff, React Query, IndexedDB and Web Locks. The
// runner owns a loopback-only Hub stub; no production root, auth or SSE runs.
const params = new URLSearchParams(location.search)
const mode = params.get('mode')!
const bucket = params.get('bucket')!
const tab = params.get('tab')!
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
const api = new ApiClient(`fixture-${bucket}`)
setActiveOfflineCacheScope(`offline:${bucket}`)
const initial = Array.from({ length: 50 }, (_, index) => ({
    id: `s${String(index).padStart(2, '0')}`, updatedAt: 1700000000000, activeAt: 1700000000000,
    active: false, thinking: false, contentRevision: 20, lastUserMessageAt: 1700000000000
})) as SessionSummary[]
const root = createRoot(document.getElementById('root')!)
const events: { granted: boolean }[] = []
// A transparent observer: both pages still go through the browser's actual
// ifAvailable lock arbitration, not a test double.
const lock = navigator.locks.request.bind(navigator.locks)
Object.defineProperty(navigator.locks, 'request', {
    value(name: string, options: LockOptions, callback: LockGrantedCallback) {
        return lock(name, options, held => {
            events.push({ granted: !!held })
            return callback(held)
        })
    }
})
const transport = window.fetch.bind(window)
let stage = 'cold'
let inFlight = 0
window.fetch = async (resource, options) => {
    const url = new URL(resource instanceof Request ? resource.url : String(resource), location.href)
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/sessions/')) throw Error(`Unexpected fetch ${url.pathname}`)
    const page = url.pathname.endsWith('/messages')
    const kind = !page ? 'detail' : options?.priority === 'low' ? 'warm' : 'open'
    const headers = new Headers(options?.headers)
    headers.set('X-Probe', [bucket, tab, stage, kind].join('/'))
    inFlight++
    try { return await transport(resource, { ...options, headers }) } finally { inFlight-- }
}
function Mount({ list }: { list: SessionSummary[] }) {
    useEagerSessionPrefetch(api, list, mode === 'eager', mode === 'baseline', true, null)
    return null
}
const probe = {
    events,
    render(next: string) {
        stage = next
        const list = initial.map(row => ({ ...row }))
        client.setQueryData(queryKeys.sessions, { sessions: list })
        root.render(<QueryClientProvider client={client}><Mount list={list} /></QueryClientProvider>)
    },
    async snapshot() {
        const entries = await listTimeline(warmScope(getActiveOfflineCacheScope()))
        return { retained: entries.length, bytes: entries.reduce((sum, e) => sum + e.bytes, 0),
            first: entries.some(e => e.sessionId === 's00'), inFlight }
    },
    async open(id: string) {
        const start = performance.now()
        prefetchSessionOpenPage(api, id)
        const result = await api.getMessages(id, { limit: 20 })
        if (result.messages.length !== 20 || result.messages[0]?.id !== `${id}-1`) throw Error('wrong page')
        return Number((performance.now() - start).toFixed(1))
    }
}
declare global { interface Window { warmBudget: typeof probe } }
window.warmBudget = probe
