// From web/: node e2e/warm-budget-run.mjs [standard eager baseline heavy inflight shortflight unrelated]
// No proxy or external API, no saved browser profile. Text and timing fixed at
// the server; reported bytes are UTF-8 JSON bodies without gzip or headers.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { createServer } from 'vite'

const origin = 'http://127.0.0.1:5289'
const root = fileURLToPath(new URL('../', import.meta.url))
const cases = process.argv.slice(2)
if (!cases.length) cases.push('standard', 'eager', 'baseline', 'heavy', 'inflight', 'shortflight', 'unrelated')
const jobs = new Map(cases.map(name => [name, []]))
const errors = []
const stamp = 1700000000000
const warmDelay = bucket => bucket === 'shortflight' ? 120 : 700
const server = await createServer({
    root, configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
    resolve: { alias: { '@': `${root}src` } },
    server: { port: 5289, host: '127.0.0.1', strictPort: true, hmr: false, watch: null },
    optimizeDeps: { entries: ['e2e/warm-budget-fixture.html'] },
    plugins: [{ name: 'offline-budget-hub', configureServer(dev) {
        dev.middlewares.use('/api', (req, res) => {
            const url = new URL(req.url, origin)
            const match = /^\/sessions\/(s\d{2})(\/messages)?$/.exec(url.pathname)
            const [bucket, tab, stage, kind] = (req.headers['x-probe'] || '').split('/')
            if (!match || !jobs.has(bucket) || req.method !== 'GET') {
                errors.push(`unexpected API request ${url.pathname}`)
                res.writeHead(404).end()
                return
            }
            const id = match[1]
            const page = !!match[2]
            if (page && url.searchParams.get('limit') !== '20') errors.push(`unexpected page ${url.pathname}`)
            const length = bucket === 'heavy' ? 6000 : 1024
            const body = JSON.stringify(page ? {
                messages: Array.from({ length: 20 }, (_, i) => ({ id: `${id}-${i+1}`, seq: i+1,
                    createdAt: stamp+i+1, invokedAt: stamp+i+1, localId: null,
                    content: { role: 'user', content: { type: 'text', text: 'x'.repeat(length) } } })),
                page: { direction: 'latest', limit: 20, epoch: 1, reset: false, hasMore: false,
                    nextBeforeAt: stamp+1, nextBeforeSeq: 1, snapshotHeadAt: stamp+20, snapshotHeadSeq: 20 }
            } : { session: { id, active: false, thinking: false, activeAt: stamp, updatedAt: stamp } })
            const event = { tab, stage, id, kind, bytes: Buffer.byteLength(body), completed: false, aborted: false }
            jobs.get(bucket).push(event)
            res.once('finish', () => { event.completed = true })
            const timer = setTimeout(() => res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
                'Content-Length': event.bytes }).end(body), stage === 'competing' && kind === 'warm' ? warmDelay(bucket) : 60)
            res.once('close', () => {
                clearTimeout(timer)
                if (!res.writableFinished) event.aborted = true
            })
        })
    } }]
})
const total = list => list.reduce((n, e) => n + e.bytes, 0)
function stats(events, stage) {
    const eventsAt = events.filter(e => e.stage === stage)
    const pages = eventsAt.filter(e => e.kind === 'warm')
    const details = eventsAt.filter(e => e.kind === 'detail')
    return { pages: pages.length, unique: new Set(pages.map(e => e.id)).size, jsonBytes: total(pages),
        details: details.length, detailBytes: total(details), dispatchers: [...new Set(eventsAt.map(e => e.tab))] }
}
async function until(predicate, what, step = 75) {
    const start = Date.now()
    while (!predicate()) {
        if (errors.length || Date.now() - start > 36000) throw Error(`timeout: ${what} ${JSON.stringify(errors)}`)
        await delay(step)
    }
}
async function measure(browser, bucket) {
    const competing = ['inflight', 'shortflight', 'unrelated'].includes(bucket)
    const mode = competing ? 'eager' : bucket === 'heavy' ? 'baseline' : bucket
    assert(['standard', 'eager', 'baseline'].includes(mode))
    const n = mode === 'standard' ? 0 : mode === 'eager' ? 5 : 50
    const events = jobs.get(bucket)
    const context = await browser.newContext({ serviceWorkers: 'block' })
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
    try {
        const tabs = await Promise.all(['A', 'B'].map(async tab => {
            const page = await context.newPage()
            page.on('pageerror', error => errors.push(`${bucket} ${tab}: ${error.message}`))
            await page.goto(`${origin}/e2e/warm-budget-fixture.html?tab=${tab}&bucket=${bucket}&mode=${mode}`)
            await page.waitForFunction(() => !!window.warmBudget)
            return page
        }))
        const render = stage => Promise.all(tabs.map(p => p.evaluate(s => window.warmBudget.render(s), stage)))
        const first = tabs[0]
        async function round(stage) {
            await render(stage)
            // Last detail is scheduled after all page candidates (even the
            // ones satisfied by IDB). Require the complete run, not a timeout
            // misclassified as evidence of zero traffic.
            if (n) await until(() => events.filter(e => e.stage === stage && e.kind === 'detail' && e.completed).length >= n, `${bucket} ${stage} ${JSON.stringify(events.slice(-2))}`)
            await delay(450)
            const locks = await Promise.all(tabs.map(p => p.evaluate(() => ({ visible: document.visibilityState,
                won: window.warmBudget.events.some(e => e.granted), lost: window.warmBudget.events.some(e => !e.granted) }))))
            assert(locks.every(e => e.visible === 'visible'))
            assert.equal(locks.filter(e => e.won).length, n ? 1 : 0)
            assert.equal(locks.filter(e => e.lost).length, n ? 1 : 0)
            const data = stats(events, stage)
            assert.equal(data.dispatchers.length, n ? 1 : 0)
            assert.equal(data.pages, data.unique)
            assert.equal(data.details, n)
            const inventory = await first.evaluate(() => window.warmBudget.snapshot())
            assert.equal(inventory.inFlight, 0)
            assert(inventory.bytes <= 8 * 1024 * 1024)
            return { ...data, inventory, locks }
        }
        if (competing) {
            await render('competing')
            await until(() => events.some(e => e.kind === 'warm'), 'first warmup', 5)
            const first = events.find(e => e.kind === 'warm')
            const key = bucket === 'unrelated' ? 's49' : first.id
            assert(!first.completed)
            const ms = await tabs[first.tab === 'A' ? 0 : 1].evaluate(id => window.warmBudget.open(id), key)
            const opens = events.filter(e => e.kind === 'open')
            const reuse = bucket === 'shortflight'
            if (!(process.env.WARM_OBSERVE && bucket === 'inflight')) {
                assert.equal(opens.length, reuse ? 0 : 1)
                assert.equal(first.completed, reuse)
                if (bucket === 'inflight') assert(first.aborted, 'superseded warm GET should abort before delivering bytes')
            }
            assert.equal(events.filter(e => e.kind === 'warm').length, 1)
            console.log(JSON.stringify({ bucket, ms, newGets: opens.length, warmMs: warmDelay(bucket), openMs: 60,
                firstEndBeforeOpen: first.completed, aborted: first.aborted }))
            return
        }
        const cold = await round('cold')
        const lead = cold.dispatchers[0] === 'B' ? 1 : 0
        const click = async (who, id) => {
            const page = tabs[who]
            const previous = events.length
            const ms = await page.evaluate(key => window.warmBudget.open(key), id)
            const reads = events.slice(previous).filter(e => e.kind === 'open')
            return { ms, newGets: reads.length, bytes: total(reads) }
        }
        const hot = await click(lead, 's00')
        const repeat = await click(lead, 's00')
        const follower = await click(1 - lead, 's01')
        const unused = events.filter(e => e.kind === 'warm' && (e.id !== 's00' || hot.newGets !== 0))
        for (let i = 0; i < 3; i++) { await render('unchanged'); await delay(500) }
        await delay(900)
        const unchanged = stats(events, 'unchanged')
        assert.equal(unchanged.pages + unchanged.details, 0)
        assert.equal(repeat.newGets, 1)
        assert.equal(follower.newGets, 1)
        if (bucket !== 'heavy') assert.equal(cold.pages, n)
        if (!process.env.WARM_OBSERVE || bucket !== 'heavy') {
            assert.equal(hot.newGets, n ? 0 : 1)
            assert.equal(cold.pages, cold.inventory.retained)
        }
        // A full reload loses both React Query clients and all memory pages,
        // not the origin's IDB. Do not run the hook until both have reloaded.
        await Promise.all(tabs.map(async p => { await p.reload(); await p.waitForFunction(() => !!window.warmBudget) }))
        const reload = await round('reload')
        const diskOpen = await click(reload.dispatchers[0] === 'B' ? 1 : 0, 's00')
        if (!process.env.WARM_OBSERVE || bucket !== 'heavy') {
            assert.equal(reload.pages, 0)
            assert.equal(diskOpen.newGets, 1)
        }
        assert(events.every(e => e.completed))
        const result = { bucket, cold, unchanged, hot, repeat, follower, notHandedToClickBytes: total(unused), reload, diskOpen }
        console.log(JSON.stringify(result))
        return result
    } finally { await context.close() }
}
let browser
try {
    await server.listen()
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROME_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined) })
    const results = await Promise.allSettled(cases.map(bucket => measure(browser, bucket)))
    for (const item of results) if (item.status === 'rejected') errors.push(item.reason.stack)
    assert.deepEqual(errors, [], JSON.stringify(errors))
} finally {
    await browser?.close()
    await server.close()
}
