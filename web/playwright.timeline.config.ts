import { defineConfig } from '@playwright/test'

// Isolate timeline checks from the regular Web dev server and the budget fixture.
const channel = process.env.TIMELINE_PROJECT ?? 'webkit'

const webkitOptions = { browserName: 'webkit' as const }
const chromiumOptions = {
    browserName: 'chromium' as const,
    ...(process.env.PLAYWRIGHT_CHROME_PATH
        ? {
            launchOptions: {
                executablePath: process.env.PLAYWRIGHT_CHROME_PATH,
            },
        }
        : {}),
}

const projects = channel === 'webkit'
    ? [{ name: 'webkit', use: webkitOptions }]
    : [{ name: 'chrome-touch', use: chromiumOptions }]

export default defineConfig({
    testDir: './e2e',
    testMatch: 'timeline-*.spec.ts',
    timeout: 90_000,
    expect: { timeout: 15_000 },
    fullyParallel: false,
    workers: 1,
    reporter: [['list']],
    projects,
    use: {
        baseURL: 'http://127.0.0.1:5286',
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
    },
    webServer: {
        command: 'bunx vite --host 127.0.0.1 --port 5286 --strictPort',
        url: 'http://127.0.0.1:5286',
        reuseExistingServer: false,
        timeout: 60_000,
        stdout: 'pipe',
        stderr: 'pipe',
    },
})
