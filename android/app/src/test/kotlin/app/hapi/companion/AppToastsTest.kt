package app.hapi.companion

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.unit.dp
import androidx.navigation.NavHostController
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import app.hapi.companion.feature.sessions.ChatOpenTarget
import app.hapi.companion.feature.toasts.HubNoticeEvent
import app.hapi.companion.ui.components.HapiToastWords
import app.hapi.companion.ui.components.LocalHapiToasts
import app.hapi.companion.feature.sessions.LocalSessionActionFailures
import app.hapi.companion.feature.sessions.SessionActionFailure
import app.hapi.companion.feature.sessions.SessionActionFailures
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.SyncEvent
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The app's toasts (web `ToastProvider` + `ToastContainer`, once at the root):
 * a page composed under [AppToasts] shows into the one strip, and the strip
 * is drawn over the page, where the web's is.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class AppToastsTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `what a page says is drawn by the one strip over the page`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                AppToasts(rememberNavController(), hubGraph = null) {
                    // Any page of the app: here one that says a pin could not be updated when touched.
                    val toasts = LocalHapiToasts.current
                    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                        Box(
                            Modifier.fillMaxSize().clickable {
                                toasts.show(HapiToastWords(title = "Could not update pin", body = "HTTP 500"))
                            },
                        ) {
                            Text("The list", Modifier.align(Alignment.Center))
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
        compose.onAllNodesWithTag("toast").assertCountEquals(0)

        compose.onNodeWithText("The list").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("toast-title", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("HTTP 500").assertIsDisplayed()
        // The page is still there, under the strip.
        compose.onNodeWithText("The list").assertIsDisplayed()
    }

    @Test
    fun `ready in the visible chat is suppressed but actionable prompts locate without navigating again`() {
        val events = MutableSharedFlow<HubNoticeEvent>(extraBufferCapacity = 8)
        val opened = mutableListOf<Triple<String, ChatOpenTarget?, Boolean>>()
        val nav = mountHubToasts(events) { sessionId, target, review -> opened += Triple(sessionId, target, review) }
        compose.runOnIdle { nav.navigateHubChat("https://hub.example", "s1") }
        val current = compose.runOnIdle { nav.currentBackStackEntry }

        emit(events, "Ready for input", "s1", "Codex is waiting in Alpha")
        compose.onNodeWithTag("toast").assertDoesNotExist()
        emit(events, "Permission Request", "s1", "Bash: test", requestId = "Bash-1")
        compose.onNodeWithTag("toast").assertIsDisplayed().performClick()
        compose.runOnIdle {
            assertEquals(current, nav.currentBackStackEntry)
            assertEquals(listOf(Triple<String, ChatOpenTarget?, Boolean>("s1", ChatOpenTarget(pendingRequestId = "Bash-1"), false)), opened)
        }
        compose.onNodeWithTag("toast").assertDoesNotExist()
        emit(events, "Codex needs your input", "s1", "Choose a branch")
        compose.onNodeWithTag("toast").performClick()
        compose.runOnIdle {
            assertEquals(current, nav.currentBackStackEntry)
            assertEquals(Triple<String, ChatOpenTarget?, Boolean>("s1", null, true), opened.last())
        }
    }

    @Test
    fun `dismissing never navigates and opening another chat binds it to the Hub`() {
        val events = MutableSharedFlow<HubNoticeEvent>(extraBufferCapacity = 8)
        val nav = mountHubToasts(events)
        // A chat with the same ID on another Hub is not the notification's current chat.
        compose.runOnIdle { nav.navigateHubChat("https://other.example", "s1") }
        val original = compose.runOnIdle { nav.currentBackStackEntry }
        emit(events, "Ready for input", "s1", "Codex is waiting in Alpha")
        compose.onNodeWithTag("toast").performTouchInput {
            val start = bottomCenter - Offset(0f, 2.dp.toPx())
            swipe(start, start - Offset(0f, 65.dp.toPx()))
        }
        compose.runOnIdle { assertEquals(original, nav.currentBackStackEntry) }
        compose.onNodeWithTag("toast").assertDoesNotExist()

        emit(events, "Codex needs your input", "s1", "Choose a version")
        compose.onNodeWithTag("toast").performClick()
        compose.runOnIdle {
            val entry = checkNotNull(nav.currentBackStackEntry)
            assertEquals(Routes.CHAT, entry.destination.route)
            assertEquals("s1", entry.arguments?.getString("sessionId"))
            assertTrue(entry.isChatFromHub("https://hub.example"))
            assertEquals(original, nav.previousBackStackEntry)
        }
    }

    @Test
    fun `a settled assistant reply replaces ready and opens its source chat`() {
        val events = MutableSharedFlow<HubNoticeEvent>(extraBufferCapacity = 8)
        val nav = mountHubToasts(events)
        emit(events, "Ready for input", "s1", "Codex is waiting in Alpha")
        compose.runOnIdle { assertTrue(events.tryEmit(HubNoticeEvent.Reply("s1", "Fixed the build and ran checks."))) }
        compose.waitForIdle()
        compose.onNodeWithText("Fixed the build and ran checks.").assertIsDisplayed()
        compose.onNodeWithTag("toast").performClick()
        compose.runOnIdle { assertEquals("s1", nav.currentBackStackEntry?.arguments?.getString("sessionId")) }
        compose.runOnIdle { assertTrue(events.tryEmit(HubNoticeEvent.Reply("s1", "Visible in chat already."))) }
        compose.waitForIdle()
        compose.onNodeWithTag("toast").assertDoesNotExist()
    }

    @Test
    fun `a queue drops ready when its chat becomes visible before the card`() {
        val events = MutableSharedFlow<HubNoticeEvent>(extraBufferCapacity = 8)
        val nav = mountHubToasts(events)
        emit(events, "Paused task prompt was taken", "s-other", "The agent already took this prompt.")
        emit(events, "Ready for input", "s1", "Codex is waiting in Alpha")
        compose.runOnIdle { nav.navigateHubChat("https://hub.example", "s1") }
        compose.onNodeWithTag("toast").performTouchInput {
            val start = bottomCenter - Offset(0f, 2.dp.toPx())
            swipe(start, start - Offset(0f, 65.dp.toPx()))
        }
        compose.onNodeWithTag("toast").assertDoesNotExist()
    }

    private fun mountHubToasts(
        events: MutableSharedFlow<HubNoticeEvent>,
        openCurrent: (String, ChatOpenTarget?, Boolean) -> Unit = { _, _, _ -> },
    ): NavHostController {
        lateinit var navController: NavHostController
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                val nav = rememberNavController()
                navController = nav
                AppToasts(nav, hubGraph = null) {
                    CollectHubToasts(nav, "https://hub.example", events, LocalHapiToasts.current, onOpenCurrentChat = openCurrent)
                    NavHost(nav, startDestination = Routes.HOME) {
                        composable(Routes.HOME) { Text("Home") }
                        composable(Routes.CHAT, arguments = chatNavArguments) { entry ->
                            Text("Chat ${entry.arguments?.getString("sessionId")}")
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
        compose.waitUntil { events.subscriptionCount.value == 1 }
        return navController
    }

    private fun emit(
        events: MutableSharedFlow<HubNoticeEvent>,
        title: String,
        sessionId: String,
        body: String,
        requestId: String? = null,
    ) {
        compose.runOnIdle {
            assertTrue(events.tryEmit(HubNoticeEvent.Toast(SyncEvent.Toast(data = SyncEvent.Toast.Data(title, body, sessionId, "", requestId)))))
        }
        compose.waitForIdle()
    }

    /** Web `SessionActionErrorDialog`: mounted once at the app's root, over whatever page reported the failure. */
    @Test
    fun `a session action that failed is said by the failure dialog over the page`() {
        val failures = SessionActionFailures()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                AppToasts(rememberNavController(), hubGraph = null, failures = failures) {
                    val toasts = LocalSessionActionFailures.current
                    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                        Box(
                            Modifier.fillMaxSize().clickable {
                                toasts.report(SessionActionFailure.Reopen("s1", "The hub said no", neverAnswered = false))
                            },
                        ) {
                            Text("The page", Modifier.align(Alignment.Center))
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("Could not reopen session").assertDoesNotExist()

        compose.onNodeWithText("The page").performClick()
        compose.waitForIdle()

        compose.onNodeWithText("Could not reopen session").assertIsDisplayed()
        compose.onNodeWithText("The hub said no").assertIsDisplayed()
        compose.onNodeWithText("Close").performClick()
        compose.onNodeWithText("Could not reopen session").assertDoesNotExist()
    }
}
