import type { MessagesResponse } from '@/types/api'
import { estimateStructuredBytes, getActiveOfflineCacheScope, isIndexedDbAvailable } from './offlineCache'
import { WARM_BUDGET as budget } from './sessionPageWarmup'
import { hasTimelineVersion, readTimeline, warmScope, writeTimeline } from './timelineCache'

// Separate inventory: a speculative page may displace another seed, never an
// opened chat, its history, or any delivery state. This data is *not* proof
// of continuity and is never used to answer a foreground HTTP query.
type Seed = { version: string; savedAt: number; messages: MessagesResponse['messages']; epoch: number }
const usable = (scope: string) => isIndexedDbAvailable() && getActiveOfflineCacheScope() === scope

export async function saveWarmSessionPage(scope: string, sessionId: string, version: string, page: MessagesResponse): Promise<void> {
    if (!usable(scope) || page.page.direction !== 'latest' || page.page.reset) return
    const savedAt = Date.now()
    const seed: Seed = { version, savedAt, messages: page.messages, epoch: page.page.epoch }
    await writeTimeline(warmScope(scope), sessionId, seed, estimateStructuredBytes(seed, budget.perWindowBytes + 1),
        savedAt, budget, false, true)
}

export async function readWarmSessionPage(scope: string, sessionId: string): Promise<Seed | null> {
    if (!usable(scope)) return null
    const result = await readTimeline<Seed>(warmScope(scope), sessionId, Date.now())
    if (!usable(scope) || result.kind !== 'hit' || !Array.isArray(result.value?.messages)) return null
    return result.value
}

export async function hasWarmSessionPage(scope: string, sessionId: string, version: string): Promise<boolean> {
    return usable(scope) && await hasTimelineVersion(warmScope(scope), sessionId, version) && usable(scope)
}
