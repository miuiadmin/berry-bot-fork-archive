package app.hapi.data.store

import app.hapi.protocol.wire.SessionSummary
import java.io.Closeable

/**
 * Budget envelope shared across speculative prewarming transport and
 * [WarmSessionCache] — port of Web `WARM_BUDGET` (`sessionPageWarmup.ts`).
 */
data class WarmBudget(
    val perScope: Int = 50,
    val perWindowBytes: Long = 1L * 1024L * 1024L,
    val totalBytes: Long = 8L * 1024L * 1024L,
)

/** Default speculative prewarming budget: 50 sessions, 1 MiB/session, 8 MiB total. */
val WARM_BUDGET: WarmBudget = WarmBudget()

/**
 * Deterministic version key for a session summary's speculative warm page
 * (port of Web `sessionWarmVersion`): changes whenever conversation content,
 * session activity timestamp, last user prompt, or thinking state advances.
 */
fun sessionWarmVersion(summary: SessionSummary): String =
    "${summary.contentRevision ?: ""}:${summary.updatedAt}:${summary.lastUserMessageAt ?: ""}:${summary.thinking}"

/**
 * Mirror of Web `fitsWarmPrefix`: verifies that adding a speculative warm page
 * for [sessionId] (ordered by priority in [versions]) leaves room for at least
 * one admissible page ([WarmBudget.perWindowBytes]) within
 * [WarmBudget.totalBytes], preventing a 50-session sweep from evicting its own
 * higher-priority prefix on every pass.
 */
fun fitsWarmPrefix(
    versions: Map<String, String>,
    sizes: Map<String, Long>,
    sessionId: String,
    budget: WarmBudget = WARM_BUDGET,
): Boolean {
    var used = 0L
    for (key in versions.keys) {
        if (key == sessionId) {
            return used + budget.perWindowBytes <= budget.totalBytes
        }
        used += sizes[key] ?: 0L
    }
    return false
}

/**
 * Coordinates speculative background session prewarming against foreground
 * timeline traffic (port of Web `sessionPageWarmup.ts`).
 *
 * - Ref-counted [hold] / [release]: any foreground tail sync or page load holds
 *   warmup paused while active.
 * - [noteTap]: pauses background warmup for [TAP_PAUSE_MS] (1 second) and
 *   records the tapped session at the head of a bounded recent-5 priority list.
 */
class SessionWarmupCoordinator(
    private val clockMs: () -> Long = System::currentTimeMillis,
    private val tapPauseMs: Long = TAP_PAUSE_MS,
) {
    private val lock = Any()
    private var activeHolds: Int = 0
    private var tapPausedUntilMs: Long = 0L
    private val recent = ArrayDeque<String>(RECENT_TAP_LIMIT)

    /** True while any foreground hold is active or within [tapPauseMs] of a tap. */
    val isForegroundBusy: Boolean
        get() = synchronized(lock) {
            activeHolds > 0 || clockMs() < tapPausedUntilMs
        }

    /** Number of active ref-counted foreground holds (exposed for diagnostics/tests). */
    val holdCount: Int
        get() = synchronized(lock) { activeHolds }

    /** Acquire a ref-counted foreground hold; call [release] or close the returned handle. */
    fun hold(): Closeable {
        synchronized(lock) {
            activeHolds += 1
        }
        var released = false
        return Closeable {
            synchronized(lock) {
                if (!released) {
                    released = true
                    releaseLocked()
                }
            }
        }
    }

    /** Release one ref-counted foreground hold (clamped at 0). */
    fun release() {
        synchronized(lock) {
            releaseLocked()
        }
    }

    /** Run [block] while holding warmup paused, releasing even on cancellation/throw. */
    inline fun <T> withHold(block: () -> T): T {
        val handle = hold()
        return try {
            block()
        } finally {
            handle.close()
        }
    }

    /**
     * Record a user tap on [sessionId]: pauses background warmup for [tapPauseMs]
     * and moves [sessionId] to the front of [recentTaps] (capped at [RECENT_TAP_LIMIT]).
     */
    fun noteTap(sessionId: String) {
        if (sessionId.isEmpty()) return
        synchronized(lock) {
            tapPausedUntilMs = maxOf(tapPausedUntilMs, clockMs() + tapPauseMs)
            recent.remove(sessionId)
            recent.addFirst(sessionId)
            while (recent.size > RECENT_TAP_LIMIT) {
                recent.removeLast()
            }
        }
    }

    /** Recent tapped session ids, newest first (up to [RECENT_TAP_LIMIT]). */
    fun recentTaps(): List<String> = synchronized(lock) { recent.toList() }

    /** Milliseconds remaining in the post-tap pause window, or 0 when clear. */
    fun remainingPauseMs(): Long = synchronized(lock) {
        maxOf(0L, tapPausedUntilMs - clockMs())
    }

    /** Clear holds, pause deadline, and recent tap list (scope switch / tests). */
    fun reset() {
        synchronized(lock) {
            activeHolds = 0
            tapPausedUntilMs = 0L
            recent.clear()
        }
    }

    private fun releaseLocked() {
        if (activeHolds > 0) activeHolds -= 1
    }

    companion object {
        const val TAP_PAUSE_MS: Long = 1_000L
        const val RECENT_TAP_LIMIT: Int = 5
    }
}
