package app.hapi.companion

import android.app.Application
import android.content.Context
import android.content.ContextWrapper
import android.net.ConnectivityManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.text.BasicText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.lifecycle.Lifecycle
import androidx.navigation.NavBackStackEntry
import androidx.navigation.NavHostController
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.di.AppGraph
import app.hapi.companion.di.HubGraph
import app.hapi.companion.feature.chat.share.ShareCardMathWebViewClient
import app.hapi.companion.feature.chat.share.ShareCardMermaidWebViewClient
import app.hapi.companion.feature.files.HtmlPreviewWebViewClient
import app.hapi.data.auth.AuthEvents
import app.hapi.data.auth.CredentialStore
import app.hapi.data.auth.HubCredentials
import app.hapi.data.auth.InMemoryCredentialStore
import app.hapi.data.sse.AndroidNetworkMonitor
import app.hapi.data.sse.NetworkRoute
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNotSame
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * End-to-end regression suite for all background-resume crash defenses:
 * 1. Backup exclusion rules for encrypted credential preferences.
 * 2. HubGraph safe credential read, monotonic instanceId, and BOOTTIME clock fallback.
 * 3. AppGraph scope CoroutineExceptionHandler and Mutex-serialized hub swaps.
 * 4. Navigation cross-entry ViewModelStoreOwner lifecycle check & template key fixes.
 * 5. AndroidNetworkMonitor null ConnectivityManager resilience.
 * 6. WebView onRenderProcessGone protection across HTML preview, Math, and Mermaid capture.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class BackgroundResumeSafetyTest {

    @get:Rule
    val compose = createEmptyComposeRule()

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private fun repoRoot(): File {
        val fixtures = File(checkNotNull(System.getProperty("hapi.fixtures.dir")))
        return fixtures.parentFile.parentFile
    }

    private fun fakeDetail(didCrash: Boolean = false): RenderProcessGoneDetail =
        object : RenderProcessGoneDetail() {
            override fun didCrash(): Boolean = didCrash
            override fun rendererPriorityAtExit(): Int = 0
        }

    // --------------------------------------------------- 1. backup XML rules --

    @Test
    fun `backup rules exclude hapi_credentials xml alongside hapi_push_identity xml`() {
        val resXml = repoRoot().resolve("android/app/src/main/res/xml")
        val backupRules = resXml.resolve("backup_rules.xml").readText()
        val extractionRules = resXml.resolve("data_extraction_rules.xml").readText()

        assertTrue(
            backupRules.contains("""<exclude domain="sharedpref" path="hapi_credentials.xml" />"""),
            "backup_rules.xml must exclude hapi_credentials.xml",
        )
        assertTrue(
            backupRules.contains("""<exclude domain="sharedpref" path="hapi_push_identity.xml" />"""),
            "backup_rules.xml must keep excluding hapi_push_identity.xml",
        )
        assertEquals(
            2,
            Regex("""<exclude\s+domain="sharedpref"\s+path="hapi_credentials\.xml"\s*/>""")
                .findAll(extractionRules)
                .count(),
            "data_extraction_rules.xml must exclude hapi_credentials.xml from both cloud-backup and device-transfer",
        )
    }

    // ----------------------------- 2. HubGraph safety, instanceId, BOOTTIME --

    @Test
    fun `HubGraph survives throwing credential store at construction and increments instanceId`() {
        val throwingStore = object : CredentialStore {
            override fun get(hubUrl: String): HubCredentials? {
                throw SecurityException("keystore unavailable while locked")
            }

            override fun set(credentials: HubCredentials) = Unit
            override fun delete(hubUrl: String) = Unit
        }

        val first = HubGraph(
            hubUrl = "https://hub.example.test",
            credentialStore = throwingStore,
            authEvents = AuthEvents { _, _ -> },
            context = context,
            nowMs = { 0L },
        )
        val second = HubGraph(
            hubUrl = "https://hub.example.test",
            credentialStore = InMemoryCredentialStore(),
            authEvents = AuthEvents { _, _ -> },
            context = context,
            nowMs = { 0L },
        )
        try {
            assertTrue(first.instanceId > 0L)
            assertTrue(
                second.instanceId > first.instanceId,
                "expected monotonic instanceId (${second.instanceId} > ${first.instanceId})",
            )
        } finally {
            first.close()
            second.close()
        }
    }


    // ----------------------------------------- 3. AppGraph scope & swapActive --

    @Test
    fun `AppGraph scope installs CoroutineExceptionHandler and swapActiveHub publishes before closing`() {
        val graph = AppGraph(context)
        try {
            assertNotNull(
                graph.scope.coroutineContext[CoroutineExceptionHandler],
                "AppGraph.scope must carry a CoroutineExceptionHandler",
            )
            // Uncaught failure in AppGraph.scope must not crash the process.
            val done = CountDownLatch(1)
            val job = graph.scope.launch {
                try {
                    throw IllegalStateException("simulated background resume failure")
                } finally {
                    done.countDown()
                }
            }
            assertTrue(done.await(3, TimeUnit.SECONDS))
            runBlocking { job.join() }

            // Sequential and concurrent swaps produce distinct live HubGraph instances.
            runBlocking {
                graph.swapActiveHub("https://a.example.test")
                val first = assertNotNull(graph.activeHubGraph.value)
                graph.swapActiveHub("https://a.example.test")
                val second = assertNotNull(graph.activeHubGraph.value)
                assertNotSame(first, second)
                assertTrue(second.instanceId > first.instanceId)

                listOf(
                    async { graph.swapActiveHub("https://b.example.test") },
                    async { graph.swapActiveHub("https://c.example.test") },
                ).awaitAll()
                assertNotNull(graph.activeHubGraph.value)
                graph.swapActiveHub(null)
                assertNull(graph.activeHubGraph.value)
            }
        } finally {
            graph.activeHubGraph.value?.close()
            graph.scope.cancel()
        }
    }

    // ---------------------------- 4. Navigation owner lifecycle & holder keys --

    @Test
    fun `isViewModelOwnerAlive flips false once back stack entry is popped to DESTROYED`() {
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            lateinit var nav: NavHostController
            var chatEntry: NavBackStackEntry? = null
            scenario.onActivity { activity ->
                activity.setContent {
                    val controller = rememberNavController()
                    nav = controller
                    NavHost(controller, startDestination = Routes.HOME) {
                        composable(Routes.HOME) { BasicText("Home") }
                        composable(Routes.CHAT, arguments = chatNavArguments) { entry ->
                            chatEntry = entry
                            BasicText("Chat")
                        }
                    }
                }
            }
            compose.waitForIdle()

            compose.runOnIdle { nav.navigate(Routes.chat("s1")) }
            compose.waitForIdle()

            val active = assertNotNull(chatEntry)
            assertTrue(active.isViewModelOwnerAlive())

            compose.runOnIdle { nav.popBackStack() }
            compose.waitForIdle()

            assertEquals(Lifecycle.State.DESTROYED, active.lifecycle.currentState)
            assertFalse(active.isViewModelOwnerAlive())
        }
    }

    @Test
    fun `Navigation fixes literal template keys and includes instanceId on hub-scoped holders`() {
        val nav = repoRoot()
            .resolve("android/app/src/main/kotlin/app/hapi/companion/Navigation.kt")
            .readText()

        assertFalse(
            nav.contains("\${'\$'}"),
            "Navigation.kt must not contain escaped literal template placeholders",
        )
        assertTrue(nav.contains("key = \"settingsChat:\${hubGraph.hubUrl}:\${hubGraph.instanceId}\""))
        assertTrue(nav.contains("key = \"settingsShortcuts:\${hubGraph.hubUrl}:\${hubGraph.instanceId}\""))
        assertTrue(nav.contains("key = \"newSession:\${hubGraph.hubUrl}:\${hubGraph.instanceId}\""))
        assertTrue(nav.contains("key = \"chat:\${hubGraph.hubUrl}:\${hubGraph.instanceId}:\$sessionId\""))
        assertTrue(nav.contains("?.takeIf { it.isViewModelOwnerAlive() }"))
    }

    // ----------------------------------------- 5. AndroidNetworkMonitor null --

    @Test
    fun `AndroidNetworkMonitor handles null ConnectivityManager safely`() {
        val noConnectivityContext = object : ContextWrapper(context) {
            override fun getSystemService(name: String): Any? =
                if (name == Context.CONNECTIVITY_SERVICE) null else super.getSystemService(name)
        }
        assertNull(noConnectivityContext.getSystemService(ConnectivityManager::class.java))

        val routes = mutableListOf<NetworkRoute>()
        val monitor = AndroidNetworkMonitor(noConnectivityContext, routes::add)
        assertEquals(1, routes.size)
        assertNull(routes.single().networkId)

        monitor.close()
        monitor.close()
    }

    // ----------------------------------- 6. WebView onRenderProcessGone guards --

    @Test
    fun `HtmlPreviewWebViewClient onRenderProcessGone returns true, detaches view, and notifies once`() {
        val parent = FrameLayout(context)
        val webView = WebView(context)
        parent.addView(webView)

        var notifications = 0
        val client = HtmlPreviewWebViewClient(onProcessGone = { notifications += 1 })

        assertTrue(client.onRenderProcessGone(webView, fakeDetail(didCrash = false)))
        assertNull(webView.parent)
        assertEquals(1, notifications)

        // Second invocation does not throw or double-notify.
        assertTrue(client.onRenderProcessGone(webView, fakeDetail(didCrash = true)))
        assertEquals(1, notifications)
    }

    @Test
    fun `ShareCardMathWebViewClient onRenderProcessGone returns true, detaches view, and notifies`() {
        val parent = FrameLayout(context)
        val webView = WebView(context)
        parent.addView(webView)

        var goneCount = 0
        val client = ShareCardMathWebViewClient(
            onHeight = {},
            onProcessGone = { goneCount += 1 },
        )

        assertTrue(client.onRenderProcessGone(webView, fakeDetail(didCrash = false)))
        assertNull(webView.parent)
        assertEquals(1, goneCount)
    }

    @Test
    fun `ShareCardMermaidWebViewClient onRenderProcessGone returns true, detaches view, and notifies`() {
        val parent = FrameLayout(context)
        val webView = WebView(context)
        parent.addView(webView)

        var goneCount = 0
        val client = ShareCardMermaidWebViewClient(onProcessGone = { goneCount += 1 })

        assertTrue(client.onRenderProcessGone(webView, fakeDetail(didCrash = true)))
        assertNull(webView.parent)
        assertEquals(1, goneCount)
    }
}
