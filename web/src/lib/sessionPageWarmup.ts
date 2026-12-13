import type { ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'

// Shared by scheduling, the transport handoff and the IDB preview inventory.
export const WARM_BUDGET = { perScope: 50, perWindowBytes: 1024 * 1024, totalBytes: 8 * 1024 * 1024 } as const

// Hint only. Neither the unread revision nor a timestamp proves completeness.
export function sessionWarmVersion(s: SessionSummary): string {
    return `${s.contentRevision ?? ''}:${s.updatedAt}:${s.lastUserMessageAt ?? ''}:${s.thinking === true}`
}

/** Elect only the speculative dispatcher. No click or foreground operation
 *  waits for the lock. ifAvailable has no waiting queue (and cannot be used
 *  with a Web Locks signal); a lifetime signal releases any granted lock. */
export function electSessionWarmup(
    scope: string | null,
    lifetime: AbortSignal,
    onChange: (leader: boolean) => void
): void {
    if (lifetime.aborted) return
    let locks: LockManager | undefined
    try { locks = navigator.locks } catch { /* unavailable in some private contexts */ }
    if (!scope || !locks?.request) {
        onChange(true) // one bounded scheduler per visible tab
        return
    }
    let release: (() => void) | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let generation = 0
    const visible = () => !lifetime.aborted && document.visibilityState !== 'hidden'
    const reset = () => {
        generation++
        clearTimeout(retry)
        release?.()
        release = undefined
        onChange(false)
    }
    const compete = async () => {
        reset()
        if (!visible()) return
        const current = generation
        try {
            await locks.request(`hapi:session-warmup:${scope}`, { ifAvailable: true }, lock => {
                if (!visible() || current !== generation) return
                if (!lock) {
                    retry = setTimeout(compete, 5_000)
                    return
                }
                return new Promise<void>(resolve => {
                    release = resolve
                    onChange(true)
                })
            })
        } catch {
            if (visible() && current === generation) onChange(true)
        }
    }
    lifetime.addEventListener('abort', () => {
        document.removeEventListener('visibilitychange', compete)
        reset()
    }, { once: true })
    document.addEventListener('visibilitychange', compete)
    void compete()
}

// Local to this client/tab. The message store and the click path can signal
// demand without importing React, the query client or each other.
const foreground = new WeakMap<ApiClient, number>()

export function holdSessionWarmup(api: ApiClient): () => void {
    foreground.set(api, (foreground.get(api) ?? 0) + 1)
    let released = false
    return () => {
        if (released) return
        released = true
        const remaining = (foreground.get(api) ?? 1) - 1
        if (remaining > 0) foreground.set(api, remaining)
        else foreground.delete(api)
    }
}

type TapHistory = { scope: string | null; recent: string[]; resumeAt: number }
const taps = new WeakMap<ApiClient, TapHistory>()

export function noteWarmupTap(api: ApiClient, id: string): void {
    const scope = api.getReadStateScope?.() ?? null
    const recent = recentSessionTaps(api, scope)
    taps.set(api, { scope, recent: [id, ...recent.filter(other => other !== id)].slice(0, 5), resumeAt: Date.now() + 1_000 })
}

export function recentSessionTaps(api: ApiClient, scope: string | null): string[] {
    const history = taps.get(api)
    return history?.scope === scope ? history.recent : []
}

export function isSessionWarmupHeld(api: ApiClient): boolean {
    return foreground.has(api) || Date.now() < (taps.get(api)?.resumeAt ?? 0)
}
