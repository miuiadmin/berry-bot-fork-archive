import { afterEach, describe, expect, it } from 'vitest'
import {
    DEFAULT_PAGE_LATENCY_MS,
    FORWARD_PAGE_RETRY_INTERVAL_MS,
    MAX_PRELOAD_MARGIN_PX,
    MIN_COVERAGE_PROGRESS_PX,
    ReadingAnchorTracker,
    SHORT_WINDOW_AUTO_PAGE_MAX,
    ShortWindowAutoPageBudget,
    UpwardVelocityTracker,
    forwardPageRequestAllowed,
    nextLatencyEma,
    predictivePreloadMarginPx,
    rawMessageIdFromRowId,
    resolveScrollAnchorTarget
} from './timelineScrollModel'

afterEach(() => {
    document.body.innerHTML = ''
})

describe('ReadingAnchorTracker', () => {
    it('returns no compensation before anything is recorded', () => {
        const tracker = new ReadingAnchorTracker()
        expect(tracker.anchorId).toBeNull()
        expect(tracker.compensationFor({ id: 'row', topOffset: 40 }, 100, { viewportHeight: 600 })).toBeNull()
    })

    it('compensates drift from content growth above the reading row', () => {
        const tracker = new ReadingAnchorTracker()
        tracker.record({ id: 'row-8', topOffset: 120 }, 900)
        // An image above finished loading: the row moved 300px down while the
        // reader never touched the wheel.
        expect(tracker.compensationFor({ id: 'row-8', topOffset: 420 }, 900, { viewportHeight: 600 })).toBe(300)
    })

    it('compensates shrinkage above the row with a negative delta', () => {
        const tracker = new ReadingAnchorTracker()
        tracker.record({ id: 'row-8', topOffset: 420 }, 900)
        expect(tracker.compensationFor({ id: 'row-8', topOffset: 120 }, 900, { viewportHeight: 600 })).toBe(-300)
    })

    it('never fights a reader who scrolled since the record', () => {
        const tracker = new ReadingAnchorTracker()
        tracker.record({ id: 'row-8', topOffset: 120 }, 900)
        // The reader moved (or any programmatic scroll ran): adopt, don't drag.
        expect(tracker.compensationFor({ id: 'row-8', topOffset: 420 }, 650, { viewportHeight: 600 })).toBeNull()
    })

    it('ignores drift for a different row and sub-pixel noise', () => {
        const tracker = new ReadingAnchorTracker()
        tracker.record({ id: 'row-8', topOffset: 120 }, 900)
        expect(tracker.compensationFor({ id: 'row-9', topOffset: 420 }, 900, { viewportHeight: 600 })).toBeNull()
        expect(tracker.compensationFor({ id: 'row-8', topOffset: 120.4 }, 900, { viewportHeight: 600 })).toBeNull()
    })

    it('treats a drift larger than the window as a replacement, not layout churn', () => {
        const tracker = new ReadingAnchorTracker()
        tracker.record({ id: 'row-8', topOffset: 120 }, 900)
        // 4 viewports of movement with an unchanged scrollTop is a swapped
        // window; compensating would jump the reader somewhere arbitrary.
        expect(tracker.compensationFor({ id: 'row-8', topOffset: 2_600 }, 900, { viewportHeight: 600 })).toBeNull()
    })

    it('clears on a null record (tail following) and on reset', () => {
        const tracker = new ReadingAnchorTracker()
        tracker.record({ id: 'row-8', topOffset: 120 }, 900)
        tracker.record(null, 900)
        expect(tracker.anchorId).toBeNull()
        tracker.record({ id: 'row-9', topOffset: 10 }, 50)
        tracker.reset()
        expect(tracker.anchorId).toBeNull()
    })
})

describe('UpwardVelocityTracker + predictivePreloadMarginPx', () => {
    it('measures upward velocity and reports zero for downward or stale motion', () => {
        const tracker = new UpwardVelocityTracker()
        tracker.push(1000, 0)
        tracker.push(700, 100)
        tracker.push(400, 200)
        expect(tracker.upwardVelocityPxPerMs(200)).toBe(3)
        tracker.reset()
        tracker.push(400, 0)
        tracker.push(700, 200)
        expect(tracker.upwardVelocityPxPerMs(200)).toBe(0)
        tracker.reset()
        tracker.push(1000, 0)
        tracker.push(400, 50)
        expect(tracker.upwardVelocityPxPerMs(10_000)).toBe(0)
    })

    it('returns the base margin without usable velocity or latency', () => {
        const base = predictivePreloadMarginPx({
            velocityPxPerMs: 0,
            pageLatencyMs: DEFAULT_PAGE_LATENCY_MS,
            baseMarginPx: 200,
            maxMarginPx: MAX_PRELOAD_MARGIN_PX
        })
        expect(base).toBe(200)
        expect(predictivePreloadMarginPx({
            velocityPxPerMs: 2,
            pageLatencyMs: 0,
            baseMarginPx: 200,
            maxMarginPx: MAX_PRELOAD_MARGIN_PX
        })).toBe(200)
    })

    it('grows with velocity × latency and caps at the maximum', () => {
        // 2 px/ms × 300 ms = 600 px of predicted travel.
        expect(predictivePreloadMarginPx({
            velocityPxPerMs: 2,
            pageLatencyMs: 300,
            baseMarginPx: 200,
            maxMarginPx: MAX_PRELOAD_MARGIN_PX
        })).toBe(600)
        expect(predictivePreloadMarginPx({
            velocityPxPerMs: 6,
            pageLatencyMs: 300,
            baseMarginPx: 200,
            maxMarginPx: MAX_PRELOAD_MARGIN_PX
        })).toBe(MAX_PRELOAD_MARGIN_PX)
        // Slow reader: predicted travel under the base stays at the base.
        expect(predictivePreloadMarginPx({
            velocityPxPerMs: 0.2,
            pageLatencyMs: 300,
            baseMarginPx: 200,
            maxMarginPx: MAX_PRELOAD_MARGIN_PX
        })).toBe(200)
    })
})

describe('ShortWindowAutoPageBudget', () => {
    it('fills a short window at most twice beyond the first page', () => {
        const budget = new ShortWindowAutoPageBudget()
        expect(budget.pagesLeft).toBe(SHORT_WINDOW_AUTO_PAGE_MAX)
        expect(budget.canAutoLoad(true)).toBe(true)
        budget.consume()
        budget.consume()
        expect(budget.canAutoLoad(true)).toBe(false)
        expect(budget.pagesLeft).toBe(0)
    })

    it('never auto-loads a window that is not short, and re-arms when it fills', () => {
        const budget = new ShortWindowAutoPageBudget()
        budget.consume()
        budget.consume()
        expect(budget.canAutoLoad(false)).toBe(false)
        budget.noteWindow(false)
        expect(budget.canAutoLoad(true)).toBe(true)
        // A still-short window does not silently re-arm.
        const held = new ShortWindowAutoPageBudget()
        held.consume()
        held.noteWindow(true)
        expect(held.pagesLeft).toBe(1)
    })
})

describe('forwardPageRequestAllowed', () => {
    const options = { retryIntervalMs: FORWARD_PAGE_RETRY_INTERVAL_MS }

    it('allows the first request and one that applied a page', () => {
        expect(forwardPageRequestAllowed(
            { loading: false, lastRequestedAt: 0, lastRequestedHistoryVersion: null },
            1_000, 5, options
        )).toBe(true)
        expect(forwardPageRequestAllowed(
            { loading: false, lastRequestedAt: 1_000, lastRequestedHistoryVersion: 5 },
            1_100, 6, options
        )).toBe(true)
    })

    it('blocks an in-flight request and throttles a no-progress retry', () => {
        expect(forwardPageRequestAllowed(
            { loading: true, lastRequestedAt: 1_000, lastRequestedHistoryVersion: 5 },
            1_100, 5, options
        )).toBe(false)
        expect(forwardPageRequestAllowed(
            { loading: false, lastRequestedAt: 1_000, lastRequestedHistoryVersion: 5 },
            1_100, 5, options
        )).toBe(false)
        expect(forwardPageRequestAllowed(
            { loading: false, lastRequestedAt: 1_000, lastRequestedHistoryVersion: 5 },
            1_000 + FORWARD_PAGE_RETRY_INTERVAL_MS, 5, options
        )).toBe(true)
    })
})

describe('nextLatencyEma', () => {
    it('clamps samples and blends them into the running estimate', () => {
        expect(nextLatencyEma(350, 50)).toBe(260)
        expect(nextLatencyEma(350, 60_000)).toBe(1_745)
        // A non-finite sample adopts the previous estimate unchanged.
        expect(nextLatencyEma(350, Number.NaN)).toBe(350)
        expect(nextLatencyEma(0, 400)).toBe(Math.round(DEFAULT_PAGE_LATENCY_MS * 0.7 + 400 * 0.3))
    })
})

describe('rawMessageIdFromRowId + resolveScrollAnchorTarget', () => {
    function buildThread(): { viewport: HTMLElement; list: HTMLElement } {
        const viewport = document.createElement('div')
        const list = document.createElement('div')
        list.className = 'happy-thread-messages'
        viewport.append(list)
        document.body.append(viewport)
        return { viewport, list }
    }

    it('parses the raw message id out of a rendered row id', () => {
        expect(rawMessageIdFromRowId('hapi-message-user-text:raw-msg-9')).toBe('raw-msg-9')
        expect(rawMessageIdFromRowId('hapi-message-tool-group:live-1')).toBe('live-1')
        expect(rawMessageIdFromRowId('hapi-message-plain')).toBeNull()
        expect(rawMessageIdFromRowId('other-prefix:x')).toBeNull()
        expect(rawMessageIdFromRowId('hapi-message-user-text:')).toBeNull()
    })

    it('resolves the anchor by row id first', () => {
        const { viewport, list } = buildThread()
        const row = document.createElement('div')
        row.id = 'hapi-message-user-text:raw-1'
        list.append(row)
        expect(resolveScrollAnchorTarget(viewport, { id: 'hapi-message-user-text:raw-1' })).toBe(row)
    })

    it('falls back to the merged row carrying the anchor source message', () => {
        // A page merged the anchored tool row into a group: the old row id
        // no longer exists in the DOM, and the group row carries every
        // source id it absorbed.
        const { viewport, list } = buildThread()
        const merged = document.createElement('div')
        merged.id = 'hapi-message-tool-group:merged-7'
        merged.setAttribute('data-hapi-source-message-ids', 'raw-39 raw-41 raw-42')
        list.append(merged)
        expect(resolveScrollAnchorTarget(viewport, { id: 'hapi-message-tool-call:raw-41' })).toBe(merged)
    })

    it('falls back to a single-source or part-id marker inside the row', () => {
        const { viewport, list } = buildThread()
        const row = document.createElement('div')
        row.id = 'hapi-message-agent:agent-3'
        const marker = document.createElement('span')
        marker.setAttribute('data-hapi-source-message-id', 'raw-77')
        row.append(marker)
        list.append(row)
        expect(resolveScrollAnchorTarget(viewport, { id: 'hapi-message-user-text:raw-77' })).toBe(row)

        const partRow = document.createElement('div')
        partRow.id = 'hapi-message-agent:agent-4'
        partRow.setAttribute('data-hapi-source-part-message-ids', 'raw-80 raw-81')
        list.append(partRow)
        expect(resolveScrollAnchorTarget(viewport, { id: 'hapi-message-user-text:raw-81' })).toBe(partRow)
    })

    it('returns null when nothing names the anchor', () => {
        const { viewport, list } = buildThread()
        const other = document.createElement('div')
        other.id = 'hapi-message-user-text:raw-99'
        list.append(other)
        expect(resolveScrollAnchorTarget(viewport, { id: 'hapi-message-tool-call:raw-41' })).toBeNull()
        // A row with the anchor's id outside this viewport is not this
        // viewport's to restore, and carries no source marker to match.
        const outside = document.createElement('div')
        outside.id = 'hapi-message-user-text:raw-100'
        document.body.append(outside)
        expect(resolveScrollAnchorTarget(viewport, { id: 'hapi-message-user-text:raw-100' })).toBeNull()
    })
})
