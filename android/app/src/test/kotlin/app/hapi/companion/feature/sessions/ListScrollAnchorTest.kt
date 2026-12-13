package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyListItemInfo
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** The list's scroll anchor (web `SessionListScrollAnchor`): which survivor holds the viewport, and how far. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ListScrollAnchorTest {

    @get:Rule val compose = createComposeRule()

    /** The `LazyListItemInfo` the correction reads: key, offset, and the rest inert. */
    private class Item(override val key: Any, override val offset: Int) : LazyListItemInfo {
        override val index: Int get() = 0
        override val size: Int get() = 60
        override val contentType: Any? get() = null
    }

    private fun anchors(vararg pairs: Pair<Any, Int>) = pairs.toList()

    @Test
    fun `no anchors or no survivor leaves the list where Compose put it`() {
        assertNull(anchorScrollCorrection(anchors(), listOf(Item("a", 0))))
        assertNull(anchorScrollCorrection(anchors("gone" to 10), listOf(Item("a", 0))))
        assertNull(anchorScrollCorrection(anchors("a" to 10), emptyList()))
    }

    @Test
    fun `a stationary survivor asks for no scroll, a shifted one asks for its shift`() {
        // The row did not move: nothing to correct.
        assertEquals(0f, anchorScrollCorrection(anchors("a" to 0), listOf(Item("a", 0))))
        // The row moved down 100px: scrolling forward 100 puts it back.
        assertEquals(100f, anchorScrollCorrection(anchors("a" to 40), listOf(Item("a", 140))))
        // Moved up 60: scrolling back 60.
        assertEquals(-60f, anchorScrollCorrection(anchors("a" to 120), listOf(Item("a", 60))))
    }

    @Test
    fun `the least-reordered survivor wins, not the row the change just moved`() {
        // A pinned row ("just-pinned") jumped to the top — a huge shift; the
        // ordinary row below it barely moved. The web picks the one with the
        // least shift, so the correction is the small one.
        val correction = anchorScrollCorrection(
            anchors("just-pinned" to 400, "stays" to 200),
            listOf(Item("just-pinned", -800), Item("stays", 210)),
        )
        assertEquals(10f, correction)
    }

    // ---------------------------------------------------- the fingerprint --

    private fun row(id: String, unread: Boolean = false, pending: Boolean = false) = SessionRowUi(
        summary = SessionSummary(
            id = id,
            active = pending,
            pendingRequestsCount = if (pending) 1 else 0,
            metadata = SessionSummaryMetadata(path = "/repo"),
        ),
        title = id,
        projectLabel = null,
        worktreeLabel = null,
        flavor = null,
        unread = unread,
    )

    private fun section(
        kind: SessionSectionKind,
        vararg rows: SessionRowUi,
        collapsed: Boolean = false,
        key: String? = null,
    ) = SessionSectionUi(kind = kind, rows = rows.toList(), collapsed = collapsed, key = key)

    private fun fingerprint(
        sections: List<SessionSectionUi>,
        pinnedCollapsed: Boolean = false,
        inProgressCollapsed: Boolean = false,
        unfolded: Map<String, Int> = emptyMap(),
        searching: Boolean = false,
    ) = structureFingerprint(sections, pinnedCollapsed, inProgressCollapsed, unfolded, searching, 6, null, true)

    @Test
    fun `a refresh that moves no row keeps the fingerprint equal`() {
        val one = listOf(section(SessionSectionKind.RECENT, row("a"), row("b")))
        // New list instances, same rows in the same places: no anchor run.
        assertEquals(fingerprint(one), fingerprint(one.toList()))
        assertEquals(
            fingerprint(listOf(section(SessionSectionKind.DIRECTORY, row("a"), key = "g"))),
            fingerprint(listOf(section(SessionSectionKind.DIRECTORY, row("a"), key = "g"))),
        )
    }

    @Test
    fun `a row that moves or folds changes the fingerprint`() {
        val recent = listOf(section(SessionSectionKind.RECENT, row("a"), row("b")))
        val pinned = listOf(section(SessionSectionKind.PINNED, row("a")), section(SessionSectionKind.RECENT, row("b")))
        assertTrue(fingerprint(recent) != fingerprint(pinned), "a pin moves the row's section")
        assertTrue(
            fingerprint(recent) != fingerprint(recent, pinnedCollapsed = true),
            "a collapse hides the section's rows",
        )
        assertTrue(
            fingerprint(recent) != fingerprint(recent, unfolded = mapOf("g" to 12)),
            "a fold shows rows past the limit",
        )
        assertTrue(
            fingerprint(recent) != fingerprint(listOf(section(SessionSectionKind.RECENT, row("b"), row("a")))),
            "a reorder moves both rows",
        )
        assertTrue(
            fingerprint(recent) != fingerprint(listOf(section(SessionSectionKind.DIRECTORY, row("a"), collapsed = true))),
            "a directory group's own collapse hides its rows",
        )
    }

    @Test
    fun `a same-id update that changes the folded subset changes the fingerprint`() {
        // Eight rows, six shown: an unread row past the limit stays composed
        // (SessionPreviewFold), so its flag is part of the structure — an SSE
        // update that flips it changes what the list builds, not the ids.
        val plain = ('a'..'h').map { row(it.toString()) }
        val withUnread = plain.mapIndexed { index, r -> if (index == 6) row("g", unread = true) else r }
        val section = { rows: List<SessionRowUi> ->
            listOf(SessionSectionUi(kind = SessionSectionKind.DIRECTORY, rows = rows, key = "g"))
        }
        assertTrue(
            fingerprint(section(plain)) != fingerprint(section(withUnread)),
            "a row past the fold turning unread enters the composed subset",
        )
        // The same flag on a row outside a fold changes nothing: an ordinary
        // section composes its rows whatever their state, so a pure content
        // change takes no anchor run (the correction would be nothing).
        val recentPlain = listOf(section(SessionSectionKind.RECENT, row("a"), row("b")))
        val recentUnread = listOf(section(SessionSectionKind.RECENT, row("a"), row("b", unread = true)))
        assertEquals(
            fingerprint(recentPlain),
            fingerprint(recentUnread),
            "an unread flip in an unfolded section is not a structural change",
        )
    }

    @Test
    fun `the first hidden row inserts a fold item without changing visible ids`() {
        val rows = ('a'..'h').map { row(it.toString()) }
        fun directory(count: Int, collapsed: Boolean = false) = fingerprint(
            listOf(section(SessionSectionKind.DIRECTORY, *rows.take(count).toTypedArray(), collapsed = collapsed, key = "g")),
        )

        assertTrue(directory(6) != directory(7), "the expand button is a new list item")
        assertEquals(directory(7), directory(8), "a count change on an existing expand button is not structural")
        assertEquals(directory(6, collapsed = true), directory(7, collapsed = true), "a collapsed directory has no fold item")
    }

    @Test
    fun `adding an expand control to an existing collapse control changes the fingerprint`() {
        val rows = (1..13).map { row("s-$it") }
        fun directory(count: Int) = fingerprint(
            listOf(section(SessionSectionKind.DIRECTORY, *rows.take(count).toTypedArray(), key = "g")),
            unfolded = mapOf("g" to 12),
        )
        assertTrue(directory(12) != directory(13), "the same twelve visible rows now offer both controls")
    }

    @Test
    fun `the in-progress fingerprint follows the buckets, not the flattened ids`() {
        // Same flattened ids, different buckets: a reorder to the list.
        val jobsThenWorking = SessionSectionUi(
            kind = SessionSectionKind.IN_PROGRESS,
            rows = listOf(row("a"), row("b")),
            buckets = listOf(
                SessionBucketUi(RunningBucket.JOBS, listOf(row("a"))),
                SessionBucketUi(RunningBucket.WORKING, listOf(row("b"))),
            ),
        )
        val workingThenJobs = SessionSectionUi(
            kind = SessionSectionKind.IN_PROGRESS,
            rows = listOf(row("b"), row("a")),
            buckets = listOf(
                SessionBucketUi(RunningBucket.WORKING, listOf(row("b"))),
                SessionBucketUi(RunningBucket.JOBS, listOf(row("a"))),
            ),
        )
        assertTrue(
            fingerprint(listOf(jobsThenWorking)) != fingerprint(listOf(workingThenJobs)),
            "a row moving between buckets is a change of what composes",
        )
    }

    @Test
    fun `bots section collapse changes the fingerprint`() {
        val recent = listOf(section(SessionSectionKind.RECENT, row("a")))
        val open = structureFingerprint(recent, false, false, emptyMap(), false, 6, null, true, botsCollapsed = false)
        val closed = structureFingerprint(recent, false, false, emptyMap(), false, 6, null, true, botsCollapsed = true)
        assertTrue(open != closed)
    }

    @Test
    fun `expanding a collapsed directory group while scrolled keeps header Y fixed and does not auto-scroll`() {
        val alphaKey = "m1::/repo/alpha"
        val betaKey = "m1::/repo/beta"
        val gammaKey = "m1::/repo/gamma"
        val alphaRows = (1..8).map { row("a$it") }
        val betaRows = (1..5).map { row("b$it") }
        val gammaRows = (1..15).map { row("c$it") }
        var betaCollapsed by mutableStateOf(true)
        val listState = LazyListState(firstVisibleItemIndex = 3, firstVisibleItemScrollOffset = 0)

        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.width(412.dp).height(600.dp), color = MaterialTheme.hapiTokens.bg) {
                    SessionRows(
                        sections = listOf(
                            SessionSectionUi(
                                kind = SessionSectionKind.DIRECTORY,
                                rows = alphaRows,
                                title = "repo/alpha",
                                key = alphaKey,
                                collapsed = false,
                            ),
                            SessionSectionUi(
                                kind = SessionSectionKind.DIRECTORY,
                                rows = betaRows,
                                title = "repo/beta",
                                key = betaKey,
                                collapsed = betaCollapsed,
                            ),
                            SessionSectionUi(
                                kind = SessionSectionKind.DIRECTORY,
                                rows = gammaRows,
                                title = "repo/gamma",
                                key = gammaKey,
                                collapsed = false,
                            ),
                        ),
                        previewLimit = 15,
                        nowMs = 0L,
                        listState = listState,
                        onOpen = { _, _ -> },
                        onLongPress = { _, _ -> },
                        onToggleGroup = { key ->
                            if (key == betaKey) betaCollapsed = !betaCollapsed
                        },
                    )
                }
            }
        }
        compose.waitForIdle()

        assertEquals(3, listState.firstVisibleItemIndex)
        val beforeIndex = listState.firstVisibleItemIndex
        val beforeOffset = listState.firstVisibleItemScrollOffset
        val beforeHeaderTop = compose.onNodeWithTag("directory-header-$betaKey")
            .assertIsDisplayed()
            .fetchSemanticsNode()
            .boundsInRoot
            .top

        compose.onNodeWithTag("directory-header-$betaKey").performClick()
        compose.waitForIdle()
        repeat(4) {
            compose.mainClock.advanceTimeByFrame()
            compose.waitForIdle()
        }

        val afterHeaderBounds = compose.onNodeWithTag("directory-header-$betaKey")
            .assertIsDisplayed()
            .fetchSemanticsNode()
            .boundsInRoot
        val firstChildBounds = compose.onNodeWithTag("session-row-b1")
            .assertIsDisplayed()
            .fetchSemanticsNode()
            .boundsInRoot

        assertTrue(
            abs(afterHeaderBounds.top - beforeHeaderTop) <= 1f,
            "directory header must stay pinned at its Y position on expand: before=$beforeHeaderTop after=${afterHeaderBounds.top}",
        )
        assertTrue(
            firstChildBounds.top >= afterHeaderBounds.bottom,
            "expanded rows must grow strictly below the tapped header",
        )
        assertEquals(beforeIndex, listState.firstVisibleItemIndex, "manual expand must not auto-scroll index")
        assertEquals(beforeOffset, listState.firstVisibleItemScrollOffset, "manual expand must not auto-scroll offset")
    }

    @Test
    fun `clicking expand more when fold button sits at viewport top keeps first expanded row in view`() {
        val alphaKey = "m1::/repo/alpha"
        val betaKey = "m1::/repo/beta"
        val gammaKey = "m1::/repo/gamma"
        val deltaKey = "m1::/repo/delta"
        val alphaRows = (1..15).map { row("a$it") }
        val betaRows = (1..6).map { row("b$it") }
        val gammaRows = (1..6).map { row("c$it") }
        val deltaRows = (1..6).map { row("d$it") }
        // Index layout before unfold: 0=header-alpha, 1=lead, 2..7=a1..a6, 8=fold-alpha.
        // Trailing 6-row groups keep total height below index 8 > 600dp without adding extra fold buttons.
        val listState = LazyListState(firstVisibleItemIndex = 8, firstVisibleItemScrollOffset = 0)

        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.width(412.dp).height(600.dp), color = MaterialTheme.hapiTokens.bg) {
                    SessionRows(
                        sections = listOf(
                            SessionSectionUi(
                                kind = SessionSectionKind.DIRECTORY,
                                rows = alphaRows,
                                title = "repo/alpha",
                                key = alphaKey,
                                collapsed = false,
                            ),
                            SessionSectionUi(
                                kind = SessionSectionKind.DIRECTORY,
                                rows = betaRows,
                                title = "repo/beta",
                                key = betaKey,
                                collapsed = false,
                            ),
                            SessionSectionUi(
                                kind = SessionSectionKind.DIRECTORY,
                                rows = gammaRows,
                                title = "repo/gamma",
                                key = gammaKey,
                                collapsed = false,
                            ),
                            SessionSectionUi(
                                kind = SessionSectionKind.DIRECTORY,
                                rows = deltaRows,
                                title = "repo/delta",
                                key = deltaKey,
                                collapsed = false,
                            ),
                        ),
                        previewLimit = 6,
                        nowMs = 0L,
                        listState = listState,
                        onOpen = { _, _ -> },
                        onLongPress = { _, _ -> },
                        onToggleGroup = {},
                    )
                }
            }
        }
        compose.waitForIdle()

        assertEquals("fold-$alphaKey", listState.layoutInfo.visibleItemsInfo.firstOrNull()?.key)
        assertEquals(8, listState.firstVisibleItemIndex)
        assertEquals(0, listState.firstVisibleItemScrollOffset)

        compose.onNodeWithTag("session-fold-more").assertIsDisplayed().performClick()
        compose.waitForIdle()
        repeat(4) {
            compose.mainClock.advanceTimeByFrame()
            compose.waitForIdle()
        }

        assertEquals(8, listState.firstVisibleItemIndex)
        assertEquals(0, listState.firstVisibleItemScrollOffset)
        assertEquals("a7", listState.layoutInfo.visibleItemsInfo.firstOrNull()?.key)
        compose.onNodeWithTag("session-row-a7").assertIsDisplayed()
    }
}
