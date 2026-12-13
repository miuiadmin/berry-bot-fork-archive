package app.hapi.companion.feature.sessions

import app.hapi.companion.feature.settings.DisplaySettings
import app.hapi.data.network.NetworkProfile
import app.hapi.data.store.SessionWarmupCoordinator
import app.hapi.data.store.WarmSessionCache
import app.hapi.data.store.sessionWarmVersion
import app.hapi.protocol.wire.SessionSummary
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

/**
 * Speculative background session prefetcher (port of Web `useEagerSessionPrefetch.ts`,
 * `f40b8b329`):
 * - Excludes the currently selected/open session and archived sessions.
 * - Orders candidates by priority: recent taps ([SessionWarmupCoordinator.recentTaps],
 *   newest first) > pinned (`globalPinned || pinned`) > remaining sessions
 *   (active first, then `updatedAt` descending).
 * - Deduplicates by [sessionWarmVersion] so unchanged summaries are never re-downloaded
 *   after expiry; rapid version churn on the same session obeys [PAGE_COOLDOWN_MS].
 * - Enforces prefix budget via [WarmSessionCache.fitsPrefix] so lower-priority tail
 *   sessions never evict higher-priority prefix sessions.
 * - Yields immediately whenever [SessionWarmupCoordinator.isForegroundBusy] is true.
 * - Reconciles in-memory warm requests through [reconcileWarm] whenever active versions
 *   change or the prefetcher pauses/stops.
 */
class EagerSessionPrefetcher(
    sessionsFlow: Flow<List<SessionSummary>>,
    displaySettingsFlow: Flow<DisplaySettings>,
    networkProfileFlow: Flow<NetworkProfile>,
    private val prefetchSession: suspend (String) -> Unit,
    private val scope: CoroutineScope,
    private val nowMs: () -> Long = System::currentTimeMillis,
    private val staggerMs: Long = DEFAULT_STAGGER_MS,
    selectedSessionIdFlow: Flow<String?> = flowOf(null),
    private val warmupCoordinator: SessionWarmupCoordinator? = null,
    private val warmCache: WarmSessionCache? = null,
    private val reconcileWarm: ((Map<String, String>) -> Unit)? = null,
    private val warmSession: (suspend (SessionSummary, String) -> Unit)? = null,
    private val foregroundPollMs: Long = DEFAULT_FOREGROUND_POLL_MS,
) {
    private data class AttemptedWarm(
        val version: String,
        val atMs: Long,
    )

    private data class PlanSnapshot(
        val targets: List<SessionSummary>,
        val activeVersions: Map<String, String>,
        val profile: NetworkProfile,
        val enabled: Boolean,
    )

    private val attempted = LinkedHashMap<String, AttemptedWarm>()
    private var lastReconciledVersions: Map<String, String>? = null
    private var consecutiveFailures = 0
    private var backoffUntilMs = 0L
    private var runnerJob: Job? = null

    init {
        val targetFlow = combine(
            sessionsFlow,
            displaySettingsFlow.map { it.eagerLoading to it.baselineMode }.distinctUntilChanged(),
            networkProfileFlow.distinctUntilChanged(),
            selectedSessionIdFlow.distinctUntilChanged(),
        ) { sessions, (eager, baseline), profile, selectedId ->
            val enabled = (eager || baseline) && profile != NetworkProfile.SAVE_DATA
            val recentTaps = warmupCoordinator?.recentTaps().orEmpty()
            val plan = if (enabled) {
                selectPlan(
                    sessions = sessions,
                    eager = eager,
                    baseline = baseline,
                    selectedSessionId = selectedId,
                    recentTaps = recentTaps,
                )
            } else {
                emptyList()
            }
            val versions = LinkedHashMap<String, String>(plan.size)
            for (summary in plan) {
                versions[summary.id] = sessionWarmVersion(summary)
            }
            PlanSnapshot(
                targets = plan,
                activeVersions = versions,
                profile = profile,
                enabled = enabled,
            )
        }
        runnerJob = scope.launch {
            targetFlow.collectLatest { snapshot ->
                reconcileIfChanged(snapshot.activeVersions)
                if (!snapshot.enabled || snapshot.targets.isEmpty() || snapshot.profile == NetworkProfile.SAVE_DATA) {
                    return@collectLatest
                }
                prefetchPlan(snapshot.targets, snapshot.activeVersions)
            }
        }
    }

    private fun reconcileIfChanged(activeVersions: Map<String, String>) {
        val callback = reconcileWarm ?: return
        if (lastReconciledVersions == activeVersions) return
        lastReconciledVersions = activeVersions
        callback(activeVersions)
    }

    private suspend fun awaitForegroundIdle() {
        val coordinator = warmupCoordinator ?: return
        while (coordinator.isForegroundBusy) {
            val waitMs = maxOf(foregroundPollMs, coordinator.remainingPauseMs()).coerceAtLeast(1L)
            delay(waitMs)
        }
    }

    private suspend fun prefetchPlan(
        targets: List<SessionSummary>,
        activeVersions: Map<String, String>,
    ) {
        var pending = targets
        while (pending.isNotEmpty()) {
            val deferredForCooldown = mutableListOf<SessionSummary>()
            var earliestCooldownAtMs = Long.MAX_VALUE

            for (summary in pending) {
                awaitForegroundIdle()
                val now = nowMs()
                if (now < backoffUntilMs) return

                val sessionId = summary.id
                val version = activeVersions[sessionId] ?: sessionWarmVersion(summary)
                val last = attempted[sessionId]
                if (last != null) {
                    if (last.version == version) continue
                    val cooldownUntil = last.atMs + PAGE_COOLDOWN_MS
                    if (now < cooldownUntil) {
                        deferredForCooldown += summary
                        if (cooldownUntil < earliestCooldownAtMs) {
                            earliestCooldownAtMs = cooldownUntil
                        }
                        continue
                    }
                }

                val cache = warmCache
                if (cache != null) {
                    if (!cache.fitsPrefix(activeVersions, sessionId)) {
                        // A future plan may promote this session (pin/tap) into the prefix.
                        attempted.remove(sessionId)
                        continue
                    }
                    if (cache.hasVersion(sessionId, version)) {
                        recordAttempt(sessionId, version, nowMs())
                        continue
                    }
                }

                // Re-check foreground right before spending a network slot (tap may have landed during disk probe).
                awaitForegroundIdle()
                if (nowMs() < backoffUntilMs) return

                try {
                    val warm = warmSession
                    if (warm != null) {
                        warm(summary, version)
                    } else {
                        prefetchSession(sessionId)
                    }
                    recordAttempt(sessionId, version, nowMs())
                    consecutiveFailures = 0
                    backoffUntilMs = 0L
                } catch (c: CancellationException) {
                    throw c
                } catch (_: Exception) {
                    attempted.remove(sessionId)
                    consecutiveFailures += 1
                    backoffUntilMs = nowMs() + backoffDelayMs(consecutiveFailures)
                    return
                }
                if (staggerMs > 0L) delay(staggerMs)
            }

            if (deferredForCooldown.isEmpty()) break
            val beforeDelay = nowMs()
            val waitMs = (earliestCooldownAtMs - beforeDelay).coerceAtLeast(1L)
            delay(waitMs)
            // Guard against manual test clocks that do not advance with virtual delay.
            if (nowMs() <= beforeDelay) break
            pending = deferredForCooldown
        }
    }

    private fun recordAttempt(sessionId: String, version: String, atMs: Long) {
        attempted.remove(sessionId)
        attempted[sessionId] = AttemptedWarm(version = version, atMs = atMs)
        while (attempted.size > MAX_ATTEMPTED_ENTRIES) {
            val oldestKey = attempted.keys.firstOrNull() ?: break
            attempted.remove(oldestKey)
        }
    }

    fun stop() {
        runnerJob?.cancel()
        runnerJob = null
        reconcileIfChanged(emptyMap())
    }

    companion object {
        const val EAGER_TOP_N = 5
        const val BASELINE_LIMIT = 50
        const val PAGE_COOLDOWN_MS = 10_000L
        const val STALE_TTL_MS = 60_000L
        const val DEFAULT_STAGGER_MS = 200L
        const val DEFAULT_FOREGROUND_POLL_MS = 200L
        private const val MAX_ATTEMPTED_ENTRIES = BASELINE_LIMIT * 4
        private val BACKOFF_MS = longArrayOf(2_000L, 5_000L, 15_000L, 30_000L)

        fun backoffDelayMs(failures: Int): Long {
            val idx = (failures - 1).coerceIn(0, BACKOFF_MS.lastIndex)
            return BACKOFF_MS[idx]
        }

        /**
         * Ordered warm plan (port of Web `makePlan`):
         * excludes [selectedSessionId] and archived sessions, then ranks
         * [recentTaps] (most recent first) > pinned (`globalPinned || pinned`) >
         * remaining candidates (`active` descending, then `updatedAt` descending),
         * capped at [BASELINE_LIMIT] in baseline mode or [EAGER_TOP_N] in eager mode.
         */
        fun selectPlan(
            sessions: List<SessionSummary>,
            eager: Boolean,
            baseline: Boolean,
            selectedSessionId: String? = null,
            recentTaps: List<String> = emptyList(),
        ): List<SessionSummary> {
            if (!eager && !baseline) return emptyList()
            val candidates = sessions
                .filter { summary ->
                    summary.id != selectedSessionId &&
                        summary.metadata?.lifecycleState != "archived"
                }
                .sortedWith(
                    compareByDescending<SessionSummary> { it.active }
                        .thenByDescending { it.updatedAt },
                )
            if (candidates.isEmpty()) return emptyList()

            val byId = LinkedHashMap<String, SessionSummary>(candidates.size)
            for (summary in candidates) {
                byId[summary.id] = summary
            }

            val ordered = LinkedHashMap<String, SessionSummary>(candidates.size)
            for (tapId in recentTaps) {
                val summary = byId[tapId] ?: continue
                ordered.putIfAbsent(tapId, summary)
            }
            for (summary in candidates) {
                if (summary.globalPinned == true || summary.pinned == true) {
                    ordered.putIfAbsent(summary.id, summary)
                }
            }
            for (summary in candidates) {
                ordered.putIfAbsent(summary.id, summary)
            }

            val limit = if (baseline) BASELINE_LIMIT else EAGER_TOP_N
            return ordered.values.take(limit)
        }

        fun selectTargets(
            sessions: List<SessionSummary>,
            eager: Boolean,
            baseline: Boolean,
            selectedSessionId: String? = null,
            recentTaps: List<String> = emptyList(),
        ): List<String> = selectPlan(
            sessions = sessions,
            eager = eager,
            baseline = baseline,
            selectedSessionId = selectedSessionId,
            recentTaps = recentTaps,
        ).map { it.id }
    }
}
