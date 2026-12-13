import { expect, test } from '@playwright/test'

for (const width of [1366, 390]) {
    test(`connected timeline at ${width}px: slow history, missed events and local return`, async ({ page }) => {
        test.setTimeout(90_000)
        const errors: string[] = []
        page.on('pageerror', e => errors.push(e.message))
        await page.setViewportSize({ width, height: 844 })
        await page.goto('/e2e/timeline-connected.html')
        const viewport = page.locator('[data-hapi-thread-viewport="true"]')
        const state = () => page.evaluate(() => window.timeline.state())
        const settle = () => page.evaluate(async () => {
            for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame)
        })
        await expect(page.getByText(/^Timeline #2000\./).first()).toBeVisible()
        await expect.poll(async () => (await state()).first).toBe(1801)
        const browserName = await page.context().browser()?.browserType().name()
        // WebKit's Playwright build has no CDP wheel momentum, and inside the
        // initial-settle window a programmatic scroll is re-pinned to the
        // tail; wait it out (as a real reader would) before scrolling up.
        if (browserName === 'webkit') {
            await page.waitForTimeout(2000)
        }
        const leaveTail = async () => {
            if (browserName === 'webkit') {
                // A direct scrollTop write in WebKit does not fire the
                // component's scroll handler; set it and dispatch the same
                // 'scroll' event the browser would have produced.
                await viewport.evaluate((el, top) => {
                    el.scrollTop = Math.max(0, top)
                    el.dispatchEvent(new Event('scroll', { bubbles: true }))
                }, 400)
            } else {
                await viewport.hover()
                await page.mouse.wheel(0, -1600)
            }
        }
        await leaveTail()
        await expect.poll(async () => (await state()).reading).toBe('history')
        // Scroll up through all the pages. The third is deliberately delayed.
        // WebKit's build has no CDP wheel momentum, so drive the same upward
        // progress with a direct scroll the way the flick's momentum would.
        for (let i = 0; i < 10; i++) {
            const before = (await state()).first!
            if (before === 1) break
            await settle()
            if (browserName === 'webkit') {
                // One write to 0: two intermediate writes (100 then 0) were
                // observed to apply two history pages in a single round.
                await viewport.evaluate(el => {
                    el.scrollTop = 0
                    el.dispatchEvent(new Event('scroll', { bubbles: true }))
                })
            } else {
                await viewport.evaluate(el => { el.scrollTop = 100 })
                await page.mouse.wheel(0, -120)
            }
            if (i === 2) {
                await expect.poll(async () => (await state()).loading).toBe(true)
                await page.evaluate(() => window.timeline.stream())
                if (browserName === 'webkit') {
                    await viewport.evaluate(el => {
                        el.scrollTop = Math.min(el.scrollHeight, el.scrollTop + 100)
                        el.dispatchEvent(new Event('scroll', { bubbles: true }))
                    })
                } else {
                    await page.mouse.wheel(0, 100)
                }
            }
            await expect.poll(async () => (await state()).first, { timeout: 6500 }).toBeLessThan(before)
        }
        await expect.poll(async () => (await state()).first).toBe(1)
        await expect.poll(async () => (await state()).gapFilled).toBe(true)
        const anchor = page.getByText(/^Timeline #381\./).first()
        await anchor.evaluate(el => el.scrollIntoView({ block: 'center' }))
        await settle()
        const top = await anchor.evaluate(el => el.getBoundingClientRect().top)
        expect(top).toBeGreaterThan(0)
        expect(top).toBeLessThan(844)
        // Only a status update: no message event and no user send.
        await page.evaluate(() => window.timeline.finish())
        await expect.poll(async () => (await state()).complete).toBe(true)
        await settle()
        const drift = Math.abs(await anchor.evaluate(el => el.getBoundingClientRect().top) - top)
        expect(drift).toBeLessThanOrEqual(2)
        expect((await state()).reading).toBe('history')
        for (let i = 0; i < 9; i++) {
            const last = (await state()).last!
            if (last === 2003) break
            await settle()
            await viewport.evaluate(el => { el.scrollTop = el.scrollHeight })
            await expect.poll(async () => (await state()).last, { timeout: 4500 }).toBeGreaterThan(last)
        }
        await settle()
        await viewport.evaluate(el => { el.scrollTop = el.scrollHeight })
        await expect(page.getByText(/^Timeline #2003\./).first()).toBeInViewport()
        const requests = await page.evaluate(() => ({ before: window.timeline.before, after: window.timeline.after }))
        console.log({ width, drift, requests })
        expect(requests.before).toEqual([1801, 1601, 1401, 1201, 1001, 801, 601, 401, 201])
        expect(requests.after).toContain(2000)
        expect(errors).toEqual([])
    })
}
