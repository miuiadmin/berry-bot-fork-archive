import { expect, test } from '@playwright/test'

/**
 * V3 Web M3 viewport behaviour, driven against the real HappyThread component
 * and real chat pipeline in a real browser (see
 * `./timeline-reading-fixture.tsx`; no hub, no message-window store — the
 * fixture owns a trimmed window so `hasMoreNewer` can describe an ordinary
 * history window, matching the store-side V3 change).
 */
const fixture = (query: string) => `/e2e/timeline-reading-fixture.html?${query}`

async function waitForRows(page: import('@playwright/test').Page): Promise<void> {
    await expect
        .poll(() => page.evaluate(() => window.__probe.readingRowSeq()), { timeout: 10_000 })
        .not.toBeNull()
}

async function scrollViewportTo(page: import('@playwright/test').Page, target: number | 'bottom'): Promise<void> {
    await page.evaluate((position) => {
        const viewport = document.querySelector<HTMLElement>('[data-hapi-thread-viewport="true"]')
        if (!viewport) throw new Error('viewport missing')
        if (position === 'bottom') {
            viewport.scrollTop = viewport.scrollHeight
            return
        }
        viewport.scrollTop = Math.max(0, Math.min(viewport.scrollHeight, position as number))
    }, target)
}

test.describe('reading anchor vs async height changes', () => {
    test('growth above the reading row is compensated; the row the reader is on does not move', async ({ page }) => {
        await page.goto(fixture('mode=drift'))
        await waitForRows(page)
        // Past the initial-settle window (1800ms): inside it, programmatic
        // scrolls are treated as layout churn and re-pinned to the tail.
        await page.waitForTimeout(2_000)
        await scrollViewportTo(page, 0.4)
        await page.waitForTimeout(250)

        const readingSeq = await page.evaluate(() => window.__probe.readingRowSeq())
        expect(readingSeq).not.toBeNull()
        const baseline = await page.evaluate((seq) => ({
            top: window.__probe.rowTop(seq),
            scrollTop: window.__probe.scrollTop()
        }), readingSeq)
        expect(baseline.top).not.toBeNull()

        // A code block finishes highlighting / an image arrives 5 rows above.
        const grown = await page.evaluate((seq) => window.__probe.growRow(seq - 5, 300), readingSeq)
        expect(grown).toBe(true)
        await page.waitForTimeout(400)

        const after = await page.evaluate((seq) => ({
            top: window.__probe.rowTop(seq),
            scrollTop: window.__probe.scrollTop()
        }), readingSeq)
        expect(after.top).not.toBeNull()
        // The reader's row stays exactly where it was...
        expect(Math.abs((after.top ?? 0) - (baseline.top ?? 0))).toBeLessThanOrEqual(1.5)
        // ...because the viewport absorbed the growth above it.
        expect(after.scrollTop - baseline.scrollTop).toBeGreaterThan(280)
        expect(after.scrollTop - baseline.scrollTop).toBeLessThan(320)
    })

    test('growth while following the tail is followed, not compensated against', async ({ page }) => {
        await page.goto(fixture('mode=drift'))
        await waitForRows(page)
        await page.waitForTimeout(400)
        // Stay in tail mode at the bottom. The loaded window ends at 1199.
        await scrollViewportTo(page, 'bottom')
        await page.waitForTimeout(300)

        const baseline = await page.evaluate(() => ({
            bottomRowTop: window.__probe.rowTop(1199),
            scrollTop: window.__probe.scrollTop(),
            readingSeq: window.__probe.readingRowSeq()
        }))
        // Grow something in the middle of the loaded window: the tail must
        // stay pinned to the newest row.
        const grown = await page.evaluate((seq) => window.__probe.growRow(seq - 30, 300), baseline.readingSeq)
        expect(grown).toBe(true)
        await page.waitForTimeout(400)

        const after = await page.evaluate(() => ({
            bottomRowTop: window.__probe.rowTop(1199),
            scrollTop: window.__probe.scrollTop()
        }))
        expect(Math.abs((after.bottomRowTop ?? 0) - (baseline.bottomRowTop ?? 0))).toBeLessThanOrEqual(1.5)
        expect(after.scrollTop - baseline.scrollTop).toBeGreaterThan(280)
    })
})

test.describe('forward paging at the loaded bottom (non-search hasMoreNewer)', () => {
    test('reaching the loaded bottom pages forward without re-entering tail; the real tail is a tail transition', async ({ page }) => {
        await page.goto(fixture('mode=forward'))
        await waitForRows(page)
        // Past the initial-settle window: inside it a programmatic scroll is
        // treated as layout churn and cannot leave the tail.
        await page.waitForTimeout(2_000)

        // Leave the tail: the window 700..899 is ordinary history whose
        // newest end is trimmed (hasMoreNewer).
        await scrollViewportTo(page, 0.5)
        await page.waitForTimeout(200)
        const historyReached = await page.evaluate(() =>
            window.__probe.viewModeCalls.some((call) => call.mode === 'history'))
        expect(historyReached).toBe(true)
        const callsBeforeBottom = await page.evaluate(() => window.__probe.viewModeCalls.length)

        // First arrival at the loaded bottom: page forward, no tail re-entry.
        await scrollViewportTo(page, 'bottom')
        await expect
            .poll(() => page.evaluate(() => window.__probe.windowState().hi), { timeout: 5_000 })
            .toBe(1099)
        const afterFirstFill = await page.evaluate((since) => ({
            forwardLoads: window.__probe.forwardLoads,
            tailCallsSinceLeaving: window.__probe.viewModeCalls
                .slice(since)
                .filter((call) => call.mode === 'tail')
                .map((call) => call.mode)
        }), callsBeforeBottom)
        expect(afterFirstFill.forwardLoads).toBe(1)
        // No view-mode transition back to 'tail' while the window still
        // stops short of the conversation head.
        expect(afterFirstFill.tailCallsSinceLeaving).toEqual([])

        // Second arrival: the last forward page reaches the head.
        await scrollViewportTo(page, 'bottom')
        await expect
            .poll(() => page.evaluate(() => window.__probe.windowState().hi), { timeout: 5_000 })
            .toBe(1200)
        await page.waitForTimeout(150)

        // Third arrival: this bottom is the conversation's — tail mode.
        await scrollViewportTo(page, 'bottom')
        await expect
            .poll(() => page.evaluate(() => window.__probe.viewModeCalls.at(-1)?.mode), { timeout: 5_000 })
            .toBe('tail')

        const final = await page.evaluate(() => ({
            forwardLoads: window.__probe.forwardLoads,
            hasMoreNewer: window.__probe.windowState().hasMoreNewer
        }))
        expect(final.forwardLoads).toBe(2)
        expect(final.hasMoreNewer).toBe(false)
        // The forward-filled rows are actually rendered.
        await expect(page.getByText('Fixture message 1150 ')).toBeVisible()
    })
})

test.describe('bounded automatic fill of a short window', () => {
    test('fills at most two extra pages automatically, then waits for the reader', async ({ page }) => {
        await page.goto(fixture('mode=short'))
        await waitForRows(page)

        // Initial coverage page + two budget pages, then automatic demand
        // stops even though the window is still shorter than the viewport.
        await expect
            .poll(() => page.evaluate(() =>
                window.__probe.requests.filter((request) => request.direction === 'before').length
            ), { timeout: 10_000 })
            .toBe(3)
        await page.waitForTimeout(700)
        const settled = await page.evaluate(() => ({
            beforeRequests: window.__probe.requests.filter((request) => request.direction === 'before').length,
            state: window.__probe.windowState()
        }))
        expect(settled.beforeRequests).toBe(3)
        expect(settled.state.lo).toBe(520)

        // A reader gesture lifts the pause: the next page loads. WebKit's
        // Playwright build does not generate wheel momentum, so dispatch a
        // wheel event (the reader's intent) directly there.
        const browserName = await page.context().browser()?.browserType().name()
        if (browserName === 'webkit') {
            await page.evaluate(() => {
                const viewport = document.querySelector<HTMLElement>('[data-hapi-thread-viewport="true"]')
                viewport?.dispatchEvent(new WheelEvent('wheel', { deltaY: -1_000, bubbles: true, cancelable: true }))
            })
        } else {
            const viewport = page.locator('[data-hapi-thread-viewport="true"]')
            await viewport.hover()
            await page.mouse.wheel(0, -1_000)
        }
        await expect
            .poll(() => page.evaluate(() =>
                window.__probe.requests.filter((request) => request.direction === 'before').length
            ), { timeout: 5_000 })
            .toBe(4)
    })
})
