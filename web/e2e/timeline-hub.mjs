// Run from web/: bun e2e/timeline-hub.mjs (requires the hapi-hub workspace installed).
// The HTTP bridge is test-only. SQLite, MessageService, the Web ApiClient and
// timeline store are production code. No auth/session from a running Hub.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { ApiClient } from '../src/api/client'
import {
    clearMessageWindow, fetchOlderMessages, getMessageWindowState, getTimelineView,
    ingestIncomingMessages, setMessageViewMode, syncTailMessages, windowNeedsReconcile
} from '../src/lib/message-window-store'

const hub = resolve(process.env.HAPI_TEST_HUB_SRC ?? `${import.meta.dir}/../../hub/src`)
const { Store } = await import(`${hub}/store/index.ts`)
const { MessageService } = await import(`${hub}/sync/messageService.ts`)
const db = new Store(':memory:')
const { id } = db.sessions.getOrCreateSession('timeline-probe', { path: '/fixture' }, null, 'default')
const service = new MessageService(db, {}, {})
const requests = []
let insertDuringRead = false
function add(n) {
    // Multiple rows share the timestamp. `seq` is the tie-breaker on an
    // actual database page boundary, not a substitute for the time cursor.
    const local = `probe-${n}`
    db.messages.addMessage(id, { role: 'user', content: { type: 'text', text: `message ${n}` } }, local)
    db.messages.markMessagesInvoked(id, [local], 10000 + Math.floor(n / 7))
}
const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request) {
        const { pathname, searchParams: params } = new URL(request.url)
        if (request.method !== 'GET' || pathname !== `/api/sessions/${id}/messages`) return new Response(null, { status: 404 })
        const pos = key => params.has(`${key}At`) && params.has(`${key}Seq`)
            ? { at: Number(params.get(`${key}At`)), seq: Number(params.get(`${key}Seq`)) } : null
        const options = {
            before: pos('before'), after: pos('after'), until: pos('until'), limit: Number(params.get('limit')),
            epoch: params.has('epoch') ? Number(params.get('epoch')) : undefined,
            minConversation: params.has('minConversation') ? Number(params.get('minConversation')) : undefined,
            rowHashes: params.has('withRowHashes') ? { kind: 'label' } : undefined
        }
        const response = service.getMessagesPage(id, options)
        requests.push({ ...options, reset: response.page.reset, count: response.messages.length })
        if (insertDuringRead && options.after) {
            insertDuringRead = false
            add(1603)
        }
        return Response.json(response)
    }
})
const api = new ApiClient('local-probe', { baseUrl: server.url.origin })
try {
    for (let n = 1; n <= 1000; n++) add(n)
    await syncTailMessages(api, id)
    const state = () => getMessageWindowState(id)
    assert.equal(state().warning, null)
    assert.equal(state().messages.at(-1)?.seq, 1000)
    setMessageViewMode(id, 'history')
    for (let n = 0; n < 5; n++) assert.equal((await fetchOlderMessages(api, id)).kind, 'applied')
    const anchor = getTimelineView(id).messages[380].id
    for (let n = 1001; n <= 1602; n++) add(n)
    const tip = service.getMessagesPage(id, { limit: 1 }).messages.at(-1)
    ingestIncomingMessages(id, [tip])
    assert.equal(windowNeedsReconcile(id), true)
    insertDuringRead = true
    await syncTailMessages(api, id)
    assert.equal(state().warning, null)
    const catchUp = requests.filter(r => r.after)
    assert.deepEqual(catchUp.map(r => r.after.seq), [1000, 1200, 1400, 1600])
    assert.deepEqual(catchUp.map(r => r.count), [200, 200, 200, 2])
    assert(catchUp.slice(1).every(r => r.until.at === tip.invokedAt && r.until.seq === tip.seq))
    assert.equal(state().messages.at(-1)?.seq, 1602)
    await syncTailMessages(api, id)
    assert.deepEqual(state().messages.map(m => m.seq), Array.from({ length: 1603 }, (_, i) => i + 1))
    assert.equal(getTimelineView(id).messages[380].id, anchor)
    const queued = db.messages.addMessage(id, 'cancelled', 'probe-cancel')
    db.messages.cancelQueuedMessage(id, queued.id)
    await syncTailMessages(api, id)
    assert.equal(requests.at(-1).reset, true)
    assert.equal(state().epoch, db.messages.getMessageEpoch(id))
    assert.equal(state().messages.length, 200)
    assert.equal(state().messages.at(-1)?.seq, 1603)
    console.log(JSON.stringify({ engine: 'Bun SQLite + MessageService + Web ApiClient', before: requests.filter(r => r.before).length,
        checkpoints: catchUp.map(r => r.after.seq), fixedHead: tip.seq, contiguousAfterNextRead: 1603,
        anchor: 381, epochAfterCancel: state().epoch, resetRows: state().messages.length }))
} finally {
    clearMessageWindow(id)
    await server.stop(true)
    db.close()
}
