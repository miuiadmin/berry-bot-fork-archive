import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Wiring guards for the V3 Web M3 reading-position and preloading work
 * (`./timelineScrollModel` + the HappyThread glue). The behaviour itself is
 * asserted by `timelineScrollModel.test.ts` (pure models) and the
 * `web/e2e/timeline-reading-anchor.spec.ts` browser spec; these keep the
 * glue from being dropped from the component unnoticed, in the same style
 * as `HappyThread.forward-scroll.test.ts`.
 */
describe('reading anchor drift compensation wiring', () => {
    const source = readFileSync(resolve(__dirname, 'HappyThread.tsx'), 'utf8')

    const sliceFrom = (start: string, end: string): string => {
        const startIndex = source.indexOf(start)
        expect(startIndex, `expected marker: ${start}`).toBeGreaterThan(-1)
        const endIndex = source.indexOf(end, startIndex)
        expect(endIndex, `expected marker after ${start}: ${end}`).toBeGreaterThan(startIndex)
        return source.slice(startIndex, endIndex)
    }

    it('records the reading anchor on scroll (rAF) and on content resize', () => {
        const scrollRaf = sliceFrom(
            'anchor = captureReadingAnchor()\n                // The reading-anchor keeper',
            'viewport.addEventListener(\'scroll\', handleScroll'
        )
        expect(scrollRaf).toContain('readingAnchorTrackerRef.current?.record(anchor, viewport.scrollTop)')

        const flush = sliceFrom(
            'if (!widthChanged) {',
            'anchor = captureReadingAnchor()\n                readingAnchorTrackerRef'
        )
        expect(flush).toContain('compensateReadingAnchorDrift()')
        expect(flush).not.toContain('widthChanged && compensate')

        const after = sliceFrom(
            'anchor = captureReadingAnchor()\n                readingAnchorTrackerRef',
            '// Message DOM can grow after messagesVersion commits'
        )
        expect(after).toContain('readingAnchorTrackerRef.current?.record(anchor, viewport.scrollTop)')
    })

    it('compensates only with an owner viewport: pending restore and awaiting-render step aside', () => {
        const compensator = sliceFrom('const compensateReadingAnchorDrift = () => {', 'const flushResize = () => {')
        expect(compensator).toContain('resolveScrollAnchorTarget(viewport, { id: anchorId })')
        expect(compensator).toContain('tracker.compensationFor(')
        expect(compensator).toContain('if (pendingScrollRef.current) return')
        expect(compensator).toContain("if (historyLoaderRef.current.phase === 'awaiting-render') return")
    })

    it('resolves anchors through the source-message fallback (cross-page group merges)', () => {
        const restore = sliceFrom('export function restoreScrollAnchor(', 'export function cancelResidualScrollMomentum')
        expect(restore).toContain('resolveScrollAnchorTarget(viewport, anchor)')
    })
})

describe('forward-page trigger for non-search trimmed windows', () => {
    const source = readFileSync(resolve(__dirname, 'HappyThread.tsx'), 'utf8')

    const sliceFrom = (start: string, end: string): string => {
        const startIndex = source.indexOf(start)
        expect(startIndex, `expected marker: ${start}`).toBeGreaterThan(-1)
        const endIndex = source.indexOf(end, startIndex)
        expect(endIndex, `expected marker after ${start}: ${end}`).toBeGreaterThan(startIndex)
        return source.slice(startIndex, endIndex)
    }

    it('reaching the loaded bottom with newer rows pages forward instead of re-entering tail', () => {
        const setter = sliceFrom('const setAtBottomMode = (atBottom: boolean) => {', 'let pointerResumeActive')
        expect(setter).toContain('hasMoreNewerRef.current')
        expect(setter).toContain('requestForwardPageRef.current()')
        // No tail transition while the window still stops short of the head.
        expect(setter).not.toContain("atBottomRef.current = true\n        if (searchTargetHistoryLock")
        expect(setter).toContain('atBottomRef.current = false')
    })

    it('throttles forward requests that made no progress', () => {
        const trigger = sliceFrom(
            'requestForwardPageRef.current = () => {',
            '.finally(() => { loadingNewerRef.current = false })'
        )
        expect(trigger).toContain('forwardPageRequestAllowed(')
        expect(trigger).toContain('FORWARD_PAGE_RETRY_INTERVAL_MS')
        expect(trigger).toContain('forwardRequestStateRef.current = { at: now, historyVersion: historyVersionRef.current }')
    })
})

describe('bounded short-window fill and renewed coverage demand', () => {
    const source = readFileSync(resolve(__dirname, 'HappyThread.tsx'), 'utf8')

    const sliceFrom = (start: string, end: string): string => {
        const startIndex = source.indexOf(start)
        expect(startIndex, `expected marker: ${start}`).toBeGreaterThan(-1)
        const endIndex = source.indexOf(end, startIndex)
        expect(endIndex, `expected marker after ${start}: ${end}`).toBeGreaterThan(startIndex)
        return source.slice(startIndex, endIndex)
    }

    it('gates an auto-paused coverage run on the budget or real upward progress', () => {
        const gate = sliceFrom('const renewCoverageDemand = useCallback', 'const scheduleCoverageAfterSettling = useCallback')
        expect(gate).toContain('canAutoLoad(isShortWindow)')
        expect(gate).toContain('MIN_COVERAGE_PROGRESS_PX')
        expect(gate).toContain('lastCoverageAppliedScrollTopRef.current')
    })

    it('marks the applied page position and re-arms the budget when the window fills', () => {
        const apply = sliceFrom(
            'lastScrollTopRef.current = viewport.scrollTop\n            // Renewed automatic demand',
            'settlePendingLoad(\'loaded\')'
        )
        expect(apply).toContain('lastCoverageAppliedScrollTopRef.current = viewport.scrollTop')

        const coverageEffect = sliceFrom(
            '// A window that is no longer short re-arms the bounded automatic fill',
            'if (\n            !props.hasMoreMessages'
        )
        expect(coverageEffect).toContain('shortWindowAutoBudgetRef.current?.noteWindow(')
    })

    it('resets every reading-position model on session change', () => {
        const reset = sliceFrom(
            '// Reading-position models start clean per session',
            'initialScrollSessionRef.current = null'
        )
        expect(reset).toContain('readingAnchorTrackerRef.current?.reset()')
        expect(reset).toContain('velocityTrackerRef.current?.reset()')
        expect(reset).toContain('shortWindowAutoBudgetRef.current?.reset()')
        expect(reset).toContain('forwardRequestStateRef.current = { at: 0, historyVersion: null }')
    })
})

describe('predictive preloading wiring', () => {
    const source = readFileSync(resolve(__dirname, 'HappyThread.tsx'), 'utf8')

    it('sizes the preload margin from measured velocity and page latency', () => {
        const coverage = source.slice(
            source.indexOf('const needsViewportCoverage = useCallback'),
            source.indexOf('needsViewportCoverageRef.current = needsViewportCoverage')
        )
        expect(coverage).toContain('predictivePreloadMarginPx({')
        expect(coverage).toContain('upwardVelocityPxPerMs')
        expect(coverage).toContain('pageLatencyEmaRef.current')
    })

    it('samples velocity on scroll and feeds applied-page latency into the estimate', () => {
        const scrollHandler = source.slice(
            source.indexOf('const handleScroll = () => {'),
            source.indexOf('const intent = getScrollIntent({')
        )
        expect(scrollHandler).toContain('velocityTrackerRef.current?.push(viewport.scrollTop, Date.now())')

        const attempt = source.slice(
            source.indexOf("if (outcome.kind === 'applied') {"),
            source.indexOf('const pending = pendingScrollRef.current', source.indexOf("if (outcome.kind === 'applied') {"))
        )
        expect(attempt).toContain('nextLatencyEma(pageLatencyEmaRef.current')
    })
})
