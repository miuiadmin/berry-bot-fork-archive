package app.hapi.companion.feature.chat

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.feature.chat.composer.ComposerStatus
import app.hapi.companion.feature.chat.composer.ComposerStatusBar
import app.hapi.companion.feature.home.GlobalConnectionNotice
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.sse.ConnectionFailure
import app.hapi.data.sse.DisconnectReason
import app.hapi.data.sse.OutageNotice
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

class ChatStatusChromePolicyTest {
    private val idle = ChatHeaderUi("Session", active = true, thinking = false)

    @Test fun lightUsesSessionPresenceAndNeverCallsWaitingWork() {
        val working = idle.copy(thinking = true)
        val waiting = working.copy(pendingRequestsCount = 1)
        assertEquals(ChatTitleStatus.ONLINE, chatTitleStatus(idle))
        assertEquals(ChatTitleStatus.WORKING, chatTitleStatus(working))
        assertEquals(ChatTitleStatus.WAITING, chatTitleStatus(waiting))
        assertEquals(ChatTitleStatus.STOPPED, chatTitleStatus(working.copy(active = false)))
        assertEquals(ChatTitleStatus.UNKNOWN, chatTitleStatus(idle.copy(active = false), known = false))
        assertEquals(ChatTitleStatus.RESTORING, chatTitleStatus(idle.copy(active = false), restoring = true))
        assertEquals(ChatTitleStatus.OFFLINE, chatTitleStatus(working, offline = true, recovering = true))
        assertEquals(ChatTitleStatus.RECONNECTING, chatTitleStatus(working, recovering = true))
        assertEquals(listOf(ChatTitleStatus.WORKING), ChatTitleStatus.entries.filter { it.breathes })
    }

    @Test fun onlyTheMostUsefulConnectionCauseGetsACard() {
        val server = ConnectionFailure(DisconnectReason.TransportError, 503)
        val session = OutageNotice(ConnectionFailure(DisconnectReason.HeartbeatTimeout))
        assertNull(chatConnectionNotice(null, null, sessionKnownStopped = false))
        assertNull(chatConnectionNotice(null, session, sessionKnownStopped = true))
        assertEquals(ChatConnectionKind.SESSION, chatConnectionNotice(null, session, false)?.kind)
        assertEquals(ChatConnectionNotice(ChatConnectionKind.SERVER, server),
            chatConnectionNotice(GlobalConnectionNotice.Reconnecting(server), session, false))
        assertEquals(ChatConnectionNotice(ChatConnectionKind.OFFLINE),
            chatConnectionNotice(GlobalConnectionNotice.Offline, session, false))
        val auth = chatConnectionNotice(GlobalConnectionNotice.AuthRefresh(server), null, false)
        assertEquals(ChatConnectionKind.AUTH, auth?.kind)
        assertEquals(false, auth?.isTransportOutage)
    }
}

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ChatStatusChromeTest {
    @get:Rule val compose = createComposeRule()

    @Test fun connectionChangesDoNotReplaceMetadataOrMoveTitle() {
        val status = mutableStateOf(ChatTitleStatus.ONLINE)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                ChatTitle(
                    header = ChatHeaderUi("My session", "Claude Code", HeaderSecondary(HeaderSecondary.Kind.MODEL, "Sonnet"), active = true, thinking = false),
                    reconnecting = status.value == ChatTitleStatus.RECONNECTING,
                    sessionStatus = status.value,
                    retry = {},
                )
            }
        }
        val title = compose.onNodeWithTag("chat-title-heading")
        val before = title.fetchSemanticsNode().boundsInRoot
        compose.runOnIdle { status.value = ChatTitleStatus.RECONNECTING }
        compose.onNodeWithTag("chat-title-status").assertIsDisplayed()
        compose.onNodeWithText("Claude Code").assertIsDisplayed()
        compose.onNodeWithTag("chat-header-secondary").assertTextContains("Sonnet", substring = true)
        assertEquals(before, title.fetchSemanticsNode().boundsInRoot)
    }

    @Test fun diagnosticIsOptionalAndOfflineHasNoRetry() {
        val notice = mutableStateOf(ChatConnectionNotice(ChatConnectionKind.SERVER, ConnectionFailure(DisconnectReason.TransportError, 503)))
        var retries = 0
        compose.setContent { HapiTheme(darkTheme = false, dynamicColor = false) { ChatConnectionCard(notice.value) { retries++ } } }
        compose.onNodeWithText("Could not reach the server").assertIsDisplayed()
        compose.onNodeWithText("503", substring = true).assertDoesNotExist()
        compose.onNodeWithContentDescription("Show connection details").performClick()
        compose.onNodeWithText("503", substring = true).assertIsDisplayed()
        compose.onNodeWithText("Retry").performClick()
        compose.runOnIdle { assertEquals(1, retries); notice.value = ChatConnectionNotice(ChatConnectionKind.OFFLINE) }
        compose.onNodeWithText("Network disconnected").assertIsDisplayed()
        compose.onNodeWithText("Retry").assertDoesNotExist()
    }

    @Test fun composerOmitsRoutineStatusButRetainsPendingAction() {
        var picked: String? = null
        val status = mutableStateOf(ComposerStatus(thinking = true, effortLabel = "high"))
        compose.setContent { HapiTheme(darkTheme = false, dynamicColor = false) { ComposerStatusBar(true, status.value) } }
        compose.onNodeWithTag("chat-composer-status-word").assertDoesNotExist()
        compose.onNodeWithTag("chat-composer-status-right").assertIsDisplayed()
        compose.runOnIdle {
            status.value = status.value.copy(
                pendingRequests = 1,
                pendingRequestKinds = listOf("input"),
                pendingTargets = listOf(app.hapi.companion.feature.chat.composer.PendingRequestTarget("q", "input", "Choose an option")),
                pendingClick = { picked = it },
            )
        }
        compose.onNodeWithTag("chat-composer-status-word").performClick()
        compose.runOnIdle { assertEquals("q", picked) }
    }
}
