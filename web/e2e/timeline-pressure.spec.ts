import { expect, test } from '@playwright/test'

test('over budget: foreground checks repair a silent gap and the final row while reading', async ({ page, browserName }) => {
    test.setTimeout(90_000)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/e2e/timeline-connected.html?heavy=1')
    const viewport = page.locator('[data-hapi-thread-viewport="true"]')
    const state = () => page.evaluate(() => window.timeline.state())
    const frames = () => page.evaluate(async () => {
        for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame)
    })
    await expect.poll(async () => (await state()).first).toBe(1801)
    await expect(page.getByText(/^Timeline #1999\./).first()).toBeVisible()
    if (browserName === 'webkit') {
        // Playwright WebKit has no native wheel API in mobile emulation.
        await page.waitForTimeout(2000)
        await viewport.evaluate(el => { el.scrollTop -= 1800 })
    } else {
        await viewport.hover()
        await page.mouse.wheel(0, -1800)
    }
    await expect.poll(async () => (await state()).reading).toBe('history')
    for (let i = 0; i < 10; i++) {
        const first = (await state()).first!
        if (first <= 401) break
        await frames()
        // One near-top crossing per step: two scrollTop writes can trigger two
        // separate page loads in WebKit when a cached page resolves quickly.
        if (browserName === 'webkit') await viewport.evaluate(el => { el.scrollTop = 0 })
        else {
            await viewport.evaluate(el => { el.scrollTop = 100 })
            await page.mouse.wheel(0, -120)
        }
        await expect.poll(async () => (await state()).first).toBeLessThan(first)
    }
    expect(await state()).toMatchObject({ first: 401, canAdvance: true, requiresReset: false })
    expect((await state()).tailLength).toBeLessThanOrEqual(400)
    const anchor = page.getByText(/^Timeline #681\./).first()
    await anchor.evaluate(el => el.scrollIntoView({ block: 'center' }))
    await frames()
    await expect(anchor).toBeInViewport()
    const top = await anchor.evaluate(el => el.getBoundingClientRect().top)
    await page.evaluate(() => window.timeline.stream())
    await expect.poll(async () => (await state()).gapFilled).toBe(true)
    await page.evaluate(() => window.timeline.finish())
    await expect.poll(async () => (await state()).tail).toEqual([2000, 2001, 2002, 2003])
    await frames()
    const drift = Math.abs(await anchor.evaluate(el => el.getBoundingClientRect().top) - top)
    expect(drift).toBeLessThanOrEqual(2)
    expect((await state()).reading).toBe('history')
    // The middle was genuinely evicted. Only its missing pieces need reads.
    for (let i = 0; i < 10; i++) {
        const last = (await state()).last!
        if (last === 2003) break
        await frames()
        await viewport.evaluate(el => { el.scrollTop = el.scrollHeight })
        await expect.poll(async () => (await state()).last).toBeGreaterThan(last)
    }
    await frames()
    await viewport.evaluate(el => { el.scrollTop = el.scrollHeight })
    await expect(page.getByText(/^Timeline #2003\./).first()).toBeInViewport()
    const requests = await page.evaluate(() => ({ before: window.timeline.before, after: window.timeline.after }))
    console.log({ drift, requests })
    expect(new Set(requests.before).size).toBe(requests.before.length)
    expect(requests.after).toContain(2000)
    const middle = requests.after.filter(n => n < 2000)
    expect(middle.length).toBeGreaterThan(0)
    expect(new Set(middle).size).toBe(middle.length)
    expect((await state()).warning).toBeNull()
})
