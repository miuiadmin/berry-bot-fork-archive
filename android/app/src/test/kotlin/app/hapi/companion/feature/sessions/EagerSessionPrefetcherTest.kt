package app.hapi.companion.feature.sessions

import app.hapi.companion.feature.settings.DisplaySettings
import app.hapi.data.network.NetworkProfile
import app.hapi.data.store.SessionWarmupCoordinator
import app.hapi.data.store.WarmBudget
import app.hapi.data.store.WarmSessionCache
import app.hapi.data.store.sessionWarmVersion
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import java.io.File
import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonPrimitive

@OptIn(ExperimentalCoroutinesApi::class)
class EagerSessionPrefetcherTest {

    private fun summary(
        id: String,
        active: Boolean,
        updatedAt: Long,
        contentRevision: Long? = 1L,
        pinned: Boolean? = null,
        globalPinned: Boolean? = null,
        archived: Boolean = false,
    ) = SessionSummary(
        id = id,
        active = active,
        updatedAt = updatedAt,
        contentRevision = contentRevision,
        pinned = pinned,
        globalPinned = globalPinned,
        metadata = if (archived) {
            SessionSummaryMetadata(path = "/tmp/$id", lifecycleState = "archived")
        } else {
            null
        },
    )

    private fun sampleResponse(id: String, bodyChars: Int = 64) = MessagesResponse(
        messages = listOf(
            DecryptedMessage(
                id = "msg-$id",
                seq = 1L,
                content = JsonPrimitive("x".repeat(bodyChars)),
                createdAt = 1_000L,
            ),
        ),
        page = MessagesPage(
            direction = "latest",
            limit = 20,
            epoch = 1L,
            reset = true,
            hasMore = false,
        ),
    )

    @Test
    fun `selectTargets picks active plus top 5 in eager mode and all in baseline mode`() {
        val list = listOf(
            summary("a1", true, 100),
            summary("s1", false, 900),
            summary("s2", false, 800),
            summary("s3", false, 700),
            summary("s4", false, 600),
            summary("s5", false, 500),
            summary("s6", false, 400),
        )
        assertEquals(emptyList(), EagerSessionPrefetcher.selectTargets(list, eager = false, baseline = false))
        assertEquals(listOf("a1", "s1", "s2", "s3", "s4"), EagerSessionPrefetcher.selectTargets(list, eager = true, baseline = false))
        assertEquals(7, EagerSessionPrefetcher.selectTargets(list, eager = false, baseline = true).size)
    }

    @Test
    fun `selectTargets excludes selected and archived sessions and ranks recent taps then pinned then active`() {
        val list = listOf(
            summary("selected", active = true, updatedAt = 9_000L, globalPinned = true),
            summary("archived", active = false, updatedAt = 8_000L, archived = true),
            summary("recent-old", active = false, updatedAt = 100L),
            summary("recent-new", active = false, updatedAt = 50L),
            summary("pin-global", active = false, updatedAt = 200L, globalPinned = true),
            summary("pin-local", active = false, updatedAt = 300L, pinned = true),
            summary("active-1", active = true, updatedAt = 400L),
            summary("idle-1", active = false, updatedAt = 500L),
        )
        val targets = EagerSessionPrefetcher.selectTargets(
            sessions = list,
            eager = false,
            baseline = true,
            selectedSessionId = "selected",
            recentTaps = listOf("recent-new", "recent-old", "archived", "selected"),
        )
        assertEquals(
            listOf("recent-new", "recent-old", "pin-local", "pin-global", "active-1", "idle-1"),
            targets,
        )
    }

    @Test
    fun `prefetcher runs in eager mode and pauses on save data`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sessions = MutableStateFlow(listOf(summary("s1", true, 500), summary("s2", false, 400)))
        val settings = MutableStateFlow(DisplaySettings(eagerLoading = true))
        val profile = MutableStateFlow(NetworkProfile.SAVE_DATA)
        val fetched = mutableListOf<String>()

        val prefetcher = EagerSessionPrefetcher(
            sessionsFlow = sessions,
            displaySettingsFlow = settings,
            networkProfileFlow = profile,
            prefetchSession = { id -> fetched += id },
            scope = backgroundScope,
            staggerMs = 0L,
        )

        assertTrue(fetched.isEmpty())
        profile.value = NetworkProfile.FAST
        assertEquals(listOf("s1", "s2"), fetched)
        prefetcher.stop()
        Unit
    }

    @Test
    fun `does not refetch unchanged version even after 60s and obeys 10s cooldown on rapid version churn`(): Unit = runTest(StandardTestDispatcher()) {
        val sessions = MutableStateFlow(listOf(summary("s1", active = true, updatedAt = 500L, contentRevision = 1L)))
        val settings = MutableStateFlow(DisplaySettings(eagerLoading = true))
        val profile = MutableStateFlow(NetworkProfile.FAST)
        val fetched = mutableListOf<Pair<String, String>>()

        val prefetcher = EagerSessionPrefetcher(
            sessionsFlow = sessions,
            displaySettingsFlow = settings,
            networkProfileFlow = profile,
            prefetchSession = {},
            warmSession = { summary, version -> fetched += summary.id to version },
            scope = backgroundScope,
            nowMs = { testScheduler.currentTime },
            staggerMs = 0L,
        )

        runCurrent()
        assertEquals(1, fetched.size)

        // Advance well beyond old 60s TTL and re-emit the exact same warm version (only activeAt changed)
        advanceTimeBy(120_000L)
        sessions.value = listOf(summary("s1", active = true, updatedAt = 500L, contentRevision = 1L).copy(activeAt = 9_999L))
        runCurrent()
        assertEquals(1, fetched.size, "Unchanged version must not be re-fetched after 60s")

        // Change version at t = 120_000 -> warms immediately (last attempt was at t = 0)
        sessions.value = listOf(summary("s1", active = true, updatedAt = 600L, contentRevision = 2L))
        runCurrent()
        assertEquals(2, fetched.size)

        // Rapid version change 3s later (< PAGE_COOLDOWN_MS = 10_000L): must wait for cooldown
        advanceTimeBy(3_000L)
        sessions.value = listOf(summary("s1", active = true, updatedAt = 700L, contentRevision = 3L))
        runCurrent()
        assertEquals(2, fetched.size, "Rapid version change within 10s cooldown must defer")

        // Advance past remaining 7s cooldown -> warms the new version
        advanceTimeBy(7_000L)
        runCurrent()
        assertEquals(3, fetched.size)
        assertEquals(sessionWarmVersion(sessions.value.first()), fetched.last().second)

        prefetcher.stop()
    }

    @Test
    fun `skips warm network call when warmCache already has exact version`(): Unit = runTest(StandardTestDispatcher()) {
        val tempDir: File = Files.createTempDirectory("eager-warm-hit").toFile()
        try {
            val cache = WarmSessionCache(dir = tempDir, io = StandardTestDispatcher(testScheduler))
            val s1 = summary("s1", active = true, updatedAt = 500L, contentRevision = 7L)
            val s2 = summary("s2", active = false, updatedAt = 400L, contentRevision = 1L)
            assertTrue(cache.save(s1.id, sessionWarmVersion(s1), sampleResponse(s1.id)))

            val sessions = MutableStateFlow(listOf(s1, s2))
            val settings = MutableStateFlow(DisplaySettings(eagerLoading = true))
            val profile = MutableStateFlow(NetworkProfile.FAST)
            val fetched = mutableListOf<String>()

            val prefetcher = EagerSessionPrefetcher(
                sessionsFlow = sessions,
                displaySettingsFlow = settings,
                networkProfileFlow = profile,
                prefetchSession = {},
                warmSession = { item, version ->
                    fetched += item.id
                    cache.save(item.id, version, sampleResponse(item.id))
                },
                scope = backgroundScope,
                nowMs = { testScheduler.currentTime },
                staggerMs = 0L,
                warmCache = cache,
            )

            runCurrent()
            assertEquals(listOf("s2"), fetched, "s1 already cached at exact version must skip network")
            prefetcher.stop()
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `enforces prefix budget so tail sessions never evict higher-priority prefix and warms promoted pin`(): Unit = runTest(StandardTestDispatcher()) {
        val tempDir: File = Files.createTempDirectory("eager-warm-budget").toFile()
        try {
            // Budget: 1000B per window, 2200B total -> after 2 pages of ~700B (1400B used),
            // 1400 + 1000 = 2400 > 2200, so s2 must NOT be warmed and must NOT evict s0.
            val budget = WarmBudget(perScope = 10, perWindowBytes = 1_000L, totalBytes = 2_200L)
            val cache = WarmSessionCache(
                dir = tempDir,
                budget = budget,
                io = StandardTestDispatcher(testScheduler),
            )
            val s0 = summary("s0", active = false, updatedAt = 900L, contentRevision = 1L)
            val s1 = summary("s1", active = false, updatedAt = 800L, contentRevision = 1L)
            val s2 = summary("s2", active = false, updatedAt = 700L, contentRevision = 1L)

            val sessions = MutableStateFlow(listOf(s0, s1, s2))
            val settings = MutableStateFlow(DisplaySettings(baselineMode = true))
            val profile = MutableStateFlow(NetworkProfile.FAST)
            val fetched = mutableListOf<String>()

            val prefetcher = EagerSessionPrefetcher(
                sessionsFlow = sessions,
                displaySettingsFlow = settings,
                networkProfileFlow = profile,
                prefetchSession = {},
                warmSession = { item, version ->
                    fetched += item.id
                    cache.save(item.id, version, sampleResponse(item.id, bodyChars = 220))
                },
                scope = backgroundScope,
                nowMs = { testScheduler.currentTime },
                staggerMs = 0L,
                warmCache = cache,
            )

            runCurrent()
            assertEquals(listOf("s0", "s1"), fetched, "s2 must be skipped by prefix budget")
            assertTrue(cache.hasVersion("s0", sessionWarmVersion(s0)), "High-priority s0 must not be evicted")
            assertFalse(cache.hasVersion("s2", sessionWarmVersion(s2)))

            // Promote s2 by pinning it: s2 moves to front of prefix and is now warmed!
            val promotedS2 = s2.copy(pinned = true)
            sessions.value = listOf(s0, s1, promotedS2)
            runCurrent()
            assertEquals(listOf("s0", "s1", "s2"), fetched)
            assertTrue(cache.hasVersion("s2", sessionWarmVersion(promotedS2)))

            prefetcher.stop()
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `pauses dispatch while warmupCoordinator foreground is busy and resumes when idle`(): Unit = runTest(StandardTestDispatcher()) {
        val coordinator = SessionWarmupCoordinator(clockMs = { testScheduler.currentTime })
        val hold = coordinator.hold()

        val sessions = MutableStateFlow(listOf(summary("s1", active = true, updatedAt = 500L)))
        val settings = MutableStateFlow(DisplaySettings(eagerLoading = true))
        val profile = MutableStateFlow(NetworkProfile.FAST)
        val fetched = mutableListOf<String>()

        val prefetcher = EagerSessionPrefetcher(
            sessionsFlow = sessions,
            displaySettingsFlow = settings,
            networkProfileFlow = profile,
            prefetchSession = { id -> fetched += id },
            scope = backgroundScope,
            nowMs = { testScheduler.currentTime },
            staggerMs = 0L,
            warmupCoordinator = coordinator,
            foregroundPollMs = 100L,
        )

        advanceTimeBy(500L)
        assertTrue(fetched.isEmpty(), "Warmup must yield while foreground hold is active")

        hold.close()
        advanceTimeBy(150L)
        assertEquals(listOf("s1"), fetched, "Warmup must resume once foreground hold is released")

        // Also yields during post-tap pause window
        coordinator.noteTap("s1")
        sessions.value = listOf(
            summary("s1", active = true, updatedAt = 500L),
            summary("s2", active = true, updatedAt = 400L),
        )
        advanceTimeBy(500L)
        assertEquals(listOf("s1"), fetched, "Warmup must pause during 1s post-tap window")

        advanceTimeBy(700L)
        assertEquals(listOf("s1", "s2"), fetched)

        prefetcher.stop()
    }

    @Test
    fun `reconciles active warm versions on change, selected session exclusion, save data, and stop`(): Unit = runTest(StandardTestDispatcher()) {
        val s1 = summary("s1", active = true, updatedAt = 500L, contentRevision = 1L)
        val s2 = summary("s2", active = false, updatedAt = 400L, contentRevision = 1L)
        val sessions = MutableStateFlow(listOf(s1, s2))
        val settings = MutableStateFlow(DisplaySettings(eagerLoading = true))
        val profile = MutableStateFlow(NetworkProfile.FAST)
        val selected = MutableStateFlow<String?>(null)
        val reconciled = mutableListOf<Map<String, String>>()

        val prefetcher = EagerSessionPrefetcher(
            sessionsFlow = sessions,
            displaySettingsFlow = settings,
            networkProfileFlow = profile,
            prefetchSession = {},
            scope = backgroundScope,
            nowMs = { testScheduler.currentTime },
            staggerMs = 0L,
            selectedSessionIdFlow = selected,
            reconcileWarm = { versions -> reconciled += versions.toMap() },
        )

        runCurrent()
        assertEquals(
            mapOf("s1" to sessionWarmVersion(s1), "s2" to sessionWarmVersion(s2)),
            reconciled.last(),
        )

        // Opening s1 excludes it from active warm versions and immediately reconciles
        selected.value = "s1"
        runCurrent()
        assertEquals(mapOf("s2" to sessionWarmVersion(s2)), reconciled.last())

        // Version advance on s2 reconciles immediately
        val s2v2 = s2.copy(contentRevision = 2L)
        sessions.value = listOf(s1, s2v2)
        runCurrent()
        assertEquals(mapOf("s2" to sessionWarmVersion(s2v2)), reconciled.last())

        // SAVE_DATA clears active warm versions
        profile.value = NetworkProfile.SAVE_DATA
        runCurrent()
        assertEquals(emptyMap(), reconciled.last())

        // Re-enable then stop -> stop reconciles emptyMap()
        profile.value = NetworkProfile.FAST
        runCurrent()
        assertEquals(mapOf("s2" to sessionWarmVersion(s2v2)), reconciled.last())
        prefetcher.stop()
        assertEquals(emptyMap(), reconciled.last())
    }
}
