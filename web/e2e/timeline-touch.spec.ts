import { expect, test, type Page } from '@playwright/test'

// Chromium exercises CDP touch input. WebKit uses synthetic touch-shaped
// events and explicit viewport movement, not native device scroll physics.
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

const CHROMIUM = (page: Page) => page.context().browser()?.browserType().name() === 'chromium'

async function viewportBox(page: Page) {
    return page.locator('[data-hapi-thread-viewport="true"]').boundingBox()
}

async function dispatchCdpTouch(
    page: Page,
    centerX: number,
    startY: number,
    endY: number,
    steps: number,
    stepMs: number
) {
    // Both endpoints must stay inside the viewport: a finger that leaves it
    // cancels the gesture instead of scrolling.
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: centerX, y: startY, id: 1 }],
    })
    for (let i = 1; i <= steps; i++) {
        await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x: centerX, y: startY + ((endY - startY) * i) / steps, id: 1 }],
        })
        await page.waitForTimeout(stepMs)
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await cdp.detach()
}

async function dispatchWebKitTouch(page: Page, centerX: number, startY: number, endY: number, steps: number, stepMs: number) {
    // WebKit's Playwright build has neither CDP nor a constructible TouchEvent.
    // Dispatch plain Events carrying touch-shaped readonly fields, move the
    // viewport's scrollTop by hand, and fire a synthetic 'scroll' event — the
    // component's scroll handler reads geometry, not the event source, so the
    // intent classification (upward history) is exercised the same way.
    // A finger dragging DOWN on the content (startY < endY) scrolls upward
    // into older history, exactly like a real phone.
    const moved = await page.evaluate(({ centerX, startY, endY, steps, stepMs }) => {
        const viewport = document.querySelector('[data-hapi-thread-viewport="true"]') as HTMLElement | null
        if (!viewport) return false
        const target = document.elementFromPoint(centerX, startY) ?? viewport
        const mk = (type: string, x: number, y: number) => {
            const event = new Event(type, { bubbles: true, cancelable: true })
            Object.defineProperty(event, 'touches', {
                value: type === 'touchend' ? [] : [{ identifier: 1, clientX: x, clientY: y }]
            })
            Object.defineProperty(event, 'changedTouches', {
                value: [{ identifier: 1, clientX: x, clientY: y }]
            })
            return event
        }
        target.dispatchEvent(mk('touchstart', centerX, startY))
        const perStep = (endY - startY) / steps
        let i = 1
        const move = () => {
            if (i > steps) {
                target.dispatchEvent(mk('touchend', centerX, endY))
                return
            }
            const y = startY + perStep * i
            target.dispatchEvent(mk('touchmove', centerX, y))
            viewport.scrollTop = Math.max(0, viewport.scrollTop - perStep)
            viewport.dispatchEvent(new Event('scroll', { bubbles: true }))
            i += 1
            setTimeout(move, stepMs)
        }
        setTimeout(move, stepMs)
        return true
    }, { centerX, startY, endY, steps, stepMs })
    if (!moved) throw new Error('viewport missing')
    await page.waitForTimeout(steps * stepMs + 200)
}

async function touchDrag(page: Page, distance: number, steps: number, stepMs: number) {
    const box = (await viewportBox(page))!
    const centerX = box.x + box.width / 2
    const startY = box.y + box.height * 0.12
    const endY = Math.min(startY + distance, box.y + box.height - 10)
    if (CHROMIUM(page)) await dispatchCdpTouch(page, centerX, startY, endY, steps, stepMs)
    else await dispatchWebKitTouch(page, centerX, startY, endY, steps, stepMs)
}

/** Move the viewport close to the top so a downward finger drag pages older history. */
async function nearTop(page: Page, offset: number) {
    await page.evaluate((target) => {
        const viewport = document.querySelector<HTMLElement>('[data-hapi-thread-viewport="true"]')
        if (viewport) {
            viewport.scrollTop = Math.max(0, Math.min(target, viewport.scrollHeight))
            viewport.dispatchEvent(new Event('scroll', { bubbles: true }))
        }
    }, offset)
}

async function flickUp(page: Page, distance: number) {
    await touchDrag(page, distance, 6, 16)
}

async function slowDragUp(page: Page, distance: number) {
    await touchDrag(page, distance, 24, 33)
}

async function settle(page: Page) {
    await page.evaluate(async () => {
        for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame)
    })
}

test.describe('touch scrolling the connected timeline (real store)', () => {
    test('downward drags load history and keep the reading row available', async ({ page }) => {
        test.setTimeout(120_000)
        const errors: string[] = []
        page.on('pageerror', e => errors.push(e.message))
        await page.goto('/e2e/timeline-connected.html')
        const state = () => page.evaluate(() => window.timeline.state())
        await expect(page.getByText(/^Timeline #2000\./).first()).toBeVisible()
        await expect.poll(async () => (await state()).first).toBe(1801)

        // Inside the initial-settle window (1800ms) a programmatic scroll is
        // re-pinned to the tail; wait it out the way a real reader would.
        if (!CHROMIUM(page)) {
            await page.waitForTimeout(2000)
        }

        await flickUp(page, 500)
        if (!CHROMIUM(page)) {
            // The synthetic WebKit gesture moves scrollTop by the drag
            // distance only; make sure the first flick actually leaves the
            // near-bottom zone so the mode transition is not suppressed.
            await page.evaluate(() => {
                const viewport = document.querySelector<HTMLElement>('[data-hapi-thread-viewport="true"]')
                if (viewport && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 600) {
                    viewport.scrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight - 900)
                    viewport.dispatchEvent(new Event('scroll', { bubbles: true }))
                }
            })
        }
        await expect.poll(async () => (await state()).reading, { timeout: 6000 }).toBe('history')

        // From 1801 to 1 is nine 200-row pages of history. Each round moves
        // the viewport near the top first, so a short downward finger drag
        // (inside the viewport for both CDP and the synthetic path) crosses
        // the sentinel and pages the next 200 rows.
        for (let round = 0; round < 9; round++) {
            const before = (await state()).first!
            if (before === 1) break
            await settle(page)
            await nearTop(page, 500)
            await flickUp(page, 700)
            await expect.poll(async () => (await state()).first, { timeout: 6500 }).toBeLessThan(before)
        }
        await expect.poll(async () => (await state()).first, { timeout: 10000 }).toBe(1)

        const anchor = page.getByText(/^Timeline #381\./).first()
        await anchor.evaluate(el => el.scrollIntoView({ block: 'center' }))
        await settle(page)
        const top = await anchor.evaluate(el => el.getBoundingClientRect().top)
        expect(top).toBeGreaterThan(0)
        expect(top).toBeLessThan(844)

        // A slow drag is a real reader move: the anchored row must still be
        // present and rendered afterwards, not evicted by a window reset.
        await slowDragUp(page, 120)
        await settle(page)
        await expect(anchor).toBeAttached()

        await page.evaluate(() => window.timeline.finish())
        await expect.poll(async () => (await state()).complete, { timeout: 15000 }).toBe(true)
        const requests = await page.evaluate(() => ({
            before: window.timeline.before,
            after: window.timeline.after
        }))
        console.log({ browser: await page.context().browser()?.browserType().name(), touchRequests: requests })
        expect(requests.after).toContain(2000)
        expect(errors).toEqual([])
    })
})

test.describe('touch scrolling the component fixture', () => {
    test('a touch flick leaves tail mode', async ({ page }) => {
        test.setTimeout(90_000)
        const errors: string[] = []
        page.on('pageerror', e => errors.push(e.message))
        await page.goto('/e2e/timeline-reading-fixture.html?mode=drift')
        await expect
            .poll(() => page.evaluate(() => window.__probe.readingRowSeq()), { timeout: 10_000 })
            .not.toBeNull()
        await page.waitForTimeout(2000)

        const beforeCalls = await page.evaluate(() => window.__probe.viewModeCalls.length)
        await flickUp(page, 900)
        if (!CHROMIUM(page)) {
            await page.evaluate(() => {
                const viewport = document.querySelector<HTMLElement>('[data-hapi-thread-viewport="true"]')
                if (viewport && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 600) {
                    viewport.scrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight - 900)
                    viewport.dispatchEvent(new Event('scroll', { bubbles: true }))
                }
            })
        }
        await expect
            .poll(() => page.evaluate(calls => window.__probe.viewModeCalls.slice(calls)
                .some(call => call.mode === 'history'), beforeCalls))
            .toBe(true)
        expect(errors).toEqual([])
    })
})
