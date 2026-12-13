package app.hapi.companion.ui.markdown

import android.content.Context
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.test.core.app.ApplicationProvider
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Verifies WebView background renderer-eviction protection in
 * [OfflineMarkdownWebViewClient] and [MathViewHeightState]: returning `true`
 * from `onRenderProcessGone` prevents Android from terminating the app process
 * when Chromium kills a backgrounded renderer.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class WebViewProcessGoneTest {

    private fun fakeDetail(didCrash: Boolean = false): RenderProcessGoneDetail =
        object : RenderProcessGoneDetail() {
            override fun didCrash(): Boolean = didCrash
            override fun rendererPriorityAtExit(): Int = 0
        }

    @Test
    fun `onRenderProcessGone returns true, detaches view from parent and notifies listener`() {
        val context: Context = ApplicationProvider.getApplicationContext()
        val parent = FrameLayout(context)
        val webView = WebView(context)
        parent.addView(webView)
        assertEquals(parent, webView.parent)

        var goneCallbacks = 0
        val client = OfflineMarkdownWebViewClient(
            onHeight = {},
            onProcessGone = { goneCallbacks += 1 },
        )

        val handled = client.onRenderProcessGone(webView, fakeDetail(didCrash = false))

        assertTrue(handled, "onRenderProcessGone must return true so the app process is not killed")
        assertNull(webView.parent, "WebView must be safely removed from its parent ViewGroup")
        assertEquals(1, goneCallbacks, "onProcessGone callback must fire to trigger recovery/fallback")
    }

    @Test
    fun `onRenderProcessGone handles crashed renderer and already-detached view without throwing`() {
        val context: Context = ApplicationProvider.getApplicationContext()
        val webView = WebView(context)
        var goneCallbacks = 0
        val client = OfflineMarkdownWebViewClient(
            onHeight = {},
            onProcessGone = { goneCallbacks += 1 },
        )

        val handled = client.onRenderProcessGone(webView, fakeDetail(didCrash = true))

        assertTrue(handled)
        assertEquals(1, goneCallbacks)
    }

    @Test
    fun `onPageFinished skips evaluation when view is marked dead or detached`() {
        val context: Context = ApplicationProvider.getApplicationContext()
        val webView = WebView(context)
        var heightReported = 0
        val deadClient = OfflineMarkdownWebViewClient(
            onHeight = { heightReported += 1 },
            isAlive = { false },
        )

        // Neither dead nor detached views should throw or report stale heights.
        deadClient.onPageFinished(webView, "file:///android_asset/katex/")
        assertEquals(0, heightReported)

        val detachedClient = OfflineMarkdownWebViewClient(
            onHeight = { heightReported += 1 },
            isAlive = { true },
        )
        detachedClient.onPageFinished(webView, "file:///android_asset/mermaid/")
        assertEquals(0, heightReported)
    }

    @Test
    fun `MathViewHeightState resetHeight clears cached height for clean recovery`() {
        val state = MathViewHeightState()
        val spec = MathRenderSpec("x^2 + y^2 = z^2", displayMode = true, textColorArgb = 0xFF000000.toInt(), fontSizePx = 16)
        state.onRender(spec)
        state.onHeightReported(84)
        assertEquals(84, state.heightCssPx)

        state.resetHeight()
        assertEquals(0, state.heightCssPx)
    }
}
