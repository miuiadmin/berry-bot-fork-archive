package app.hapi.companion.ui.markdown

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import app.hapi.companion.CrashLogStore
import app.hapi.companion.R
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.hapi
import java.io.ByteArrayInputStream
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Shared offline KaTeX WebView for markdown math.
 *
 * Offline iron rule: the only content ever loaded is
 * [buildMathDocument] HTML plus the bundled `assets/katex/` files, referenced
 * through the `file:///android_asset/katex/` base URL (asset URLs remain
 * loadable with file access disabled). [OfflineMarkdownWebViewClient] rejects
 * every http(s)/ws(s) request and [WebSettings.blockNetworkLoads] blocks the
 * network stack outright, so a hostile formula cannot make the view fetch
 * anything at runtime.
 *
 * Height adaptation: the document reports its height through the
 * `MathBridge.onHeight` JS interface (ResizeObserver + load + timeout) and
 * [OfflineMarkdownWebViewClient.onPageFinished] re-measures via
 * `evaluateJavascript(scrollHeight)`; whichever lands first wins.
 */
private class MathBridge(mainThread: Handler, onHeight: (Int) -> Unit) {
    private val handler = mainThread
    private val callback = onHeight
    private val released = AtomicBoolean(false)

    fun release() {
        released.set(true)
    }

    @JavascriptInterface
    fun onHeight(px: Int) {
        if (released.get() || px <= 0) return
        handler.post {
            if (!released.get()) callback(px)
        }
    }
}

/**
 * Rejects all network requests and handles WebView renderer termination
 * gracefully so backgrounded renderer eviction never crashes the app process.
 * Offline markdown views render from bundled assets only (KaTeX math, Mermaid diagrams).
 */
internal class OfflineMarkdownWebViewClient(
    private val onHeight: (Int) -> Unit,
    private val onProcessGone: (() -> Unit)? = null,
    private val isAlive: () -> Boolean = { true },
) : WebViewClient() {
    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
        return when (request.url.scheme?.lowercase()) {
            "http", "https", "ws", "wss" -> WebResourceResponse(
                "text/plain",
                "utf-8",
                ByteArrayInputStream(ByteArray(0)),
            )
            else -> super.shouldInterceptRequest(view, request)
        }
    }

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = true

    override fun onPageFinished(view: WebView, url: String?) {
        if (!isAlive() || !view.isAttachedToWindow) return
        runCatching {
            view.evaluateJavascript(
                "(function(){var b=document.body;return Math.max(document.documentElement?document.documentElement.scrollHeight:0,b?b.scrollHeight:0)|0})()",
            ) { value ->
                if (isAlive()) value?.toIntOrNull()?.let(onHeight)
            }
        }
    }

    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        runCatching { (view.parent as? ViewGroup)?.removeView(view) }
        runCatching { view.destroy() }
        onProcessGone?.invoke()
        return true
    }
}

/** [WebView] configured once and reused across recompositions by [render]. */
private class MathWebView(context: Context) : WebView(context) {
    private val mainThread = Handler(Looper.getMainLooper())
    private val bridge = MathBridge(mainThread) { px ->
        if (!destroyed) reportedHeight = px
    }

    @Volatile
    private var destroyed: Boolean = false
    private var superDestroyed: Boolean = false

    /** Latest height reported by the document; read by the size callback. */
    var reportedHeight: Int = 0
        set(value) {
            field = value
            if (!destroyed) onHeightChanged?.invoke(value)
        }

    /** Assigned by the composable each composition; see [render]. */
    var onHeightChanged: ((Int) -> Unit)? = null

    /** Invoked on the main thread when the WebView renderer process terminates. */
    var onProcessGone: (() -> Unit)? = null

    private var lastSpec: MathRenderSpec? = null

    init {
        @SuppressLint("SetJavaScriptEnabled")
        settings.apply {
            javaScriptEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            cacheMode = WebSettings.LOAD_NO_CACHE
            blockNetworkLoads = true
        }
        setBackgroundColor(Color.TRANSPARENT)
        isVerticalScrollBarEnabled = false
        isHorizontalScrollBarEnabled = false
        addJavascriptInterface(bridge, "MathBridge")
        webViewClient = OfflineMarkdownWebViewClient(
            onHeight = { px ->
                if (!destroyed) {
                    mainThread.post {
                        if (!destroyed) reportedHeight = px
                    }
                }
            },
            onProcessGone = { notifyProcessGone() },
            isAlive = { !destroyed },
        )
    }

    /**
     * Load [spec] unless it is byte-identical to the previous one: the Compose
     * `update` lambda runs on every recomposition and reloading would restart
     * the render loop (flicker + height churn) for unchanged formulas.
     */
    fun render(spec: MathRenderSpec) {
        if (destroyed || spec == lastSpec) return
        lastSpec = spec
        reportedHeight = 0
        loadDataWithBaseURL(
            "file:///android_asset/katex/",
            buildMathDocument(spec),
            "text/html",
            "utf-8",
            null,
        )
    }

    private fun releaseSafely() {
        destroyed = true
        bridge.release()
        mainThread.removeCallbacksAndMessages(null)
        onHeightChanged = null
    }

    private fun notifyProcessGone() {
        val listener = onProcessGone ?: return
        onProcessGone = null
        val trigger = Runnable { listener() }
        if (isAttachedToWindow) {
            post(trigger)
        } else {
            Handler(Looper.getMainLooper()).post(trigger)
        }
    }

    override fun onDetachedFromWindow() {
        releaseSafely()
        super.onDetachedFromWindow()
    }

    override fun destroy() {
        releaseSafely()
        if (!superDestroyed) {
            superDestroyed = true
            runCatching { super.destroy() }
        }
    }
}

/**
 * Height state for one mounted math WebView, stable across render-spec
 * changes (the Android view itself is reused by `AndroidView.update`).
 *
 * The height callback is installed when the Android view is created, so it
 * captures whatever state object existed then: keying the Compose state by
 * the spec (`remember(spec)`) mints a new state on every LaTeX/color/
 * font-size change while the mounted view keeps feeding the orphaned one,
 * leaving the block stuck at its minimum height. The holder is remembered
 * unkeyed and reset explicitly in [onRender] instead, so the creation-time
 * callback always writes live state. JVM-testable (snapshot state only).
 */
internal class MathViewHeightState {
    /** Latest CSS-px height reported by the mounted view for the current spec. */
    var heightCssPx by mutableIntStateOf(0)
        private set

    private var renderedSpec: MathRenderSpec? = null

    /** Called from `AndroidView.update` before each render; a new spec drops the stale height. */
    fun onRender(spec: MathRenderSpec) {
        if (spec != renderedSpec) {
            renderedSpec = spec
            heightCssPx = 0
        }
    }

    /** Resets cached height when the underlying WebView is recreated after process eviction. */
    fun resetHeight() {
        heightCssPx = 0
    }

    /** Height report from the mounted view's JS bridge; zero/invalid reports are ignored. */
    fun onHeightReported(cssPx: Int) {
        if (cssPx > 0) heightCssPx = cssPx
    }
}

/**
 * Block-level KaTeX math for chat markdown ([app.hapi.protocol.markdown.MathBlockNode]):
 * an offline [MathWebView] sized to the rendered formula, colored with the
 * ambient content color and transparent background so light/dark/OLED themes
 * apply without reloading assets. Automatically recovers once after Chromium
 * renderer termination and degrades cleanly to selectable TeX source if the
 * renderer cannot stay alive.
 */
@Composable
internal fun KaTeXMathBlock(
    latex: String,
    modifier: Modifier = Modifier,
    displayMode: Boolean = true,
) {
    val contentColor = LocalContentColor.current
    val style = LocalTextStyle.current
    val fontSize: TextUnit = if (style.fontSize != TextUnit.Unspecified) style.fontSize else 16.sp
    val density = LocalDensity.current
    // CSS px are density-independent like dp: sp crosses the WebView boundary
    // scaled by the user font scale only, never by screen density.
    val fontSizePx = spFontToCssPx(fontSize.value, density.fontScale)
    val spec = remember(latex, displayMode, contentColor, fontSizePx) {
        MathRenderSpec(latex = latex, displayMode = displayMode, textColorArgb = contentColor.toArgb(), fontSizePx = fontSizePx)
    }
    // One stable holder for the mounted view's height; a spec change resets
    // it through [MathViewHeightState.onRender] instead of re-keying Compose
    // state that the creation-time callback would no longer feed.
    val heightState = remember { MathViewHeightState() }
    var recoveryAttempt by remember { mutableIntStateOf(0) }
    var degradedToSource by remember { mutableStateOf(false) }
    LaunchedEffect(latex) {
        recoveryAttempt = 0
        degradedToSource = false
    }

    if (degradedToSource) {
        val colors = MaterialTheme.hapi
        Column(
            modifier = modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .background(colors.codeBackground)
                .clickable {
                    degradedToSource = false
                    recoveryAttempt += 1
                    heightState.resetHeight()
                }
                .padding(horizontal = 12.dp, vertical = 10.dp)
                .testTag("math-tex-fallback"),
        ) {
            Text(
                text = latex,
                style = style.copy(fontFamily = FontFamily.Monospace, fontSize = 13.sp, lineHeight = 19.sp),
                color = contentColor,
            )
            Text(
                text = stringResource(R.string.berry_md_math_reload),
                style = MaterialTheme.typography.labelSmall,
                color = colors.hint,
                modifier = Modifier.padding(top = 4.dp),
            )
        }
        return
    }

    key(recoveryAttempt) {
        AndroidView(
            modifier = modifier
                .fillMaxWidth()
                .semantics { contentDescription = latex }
                .then(
                    if (heightState.heightCssPx > 0) {
                        // The bridge reports CSS px; at the default WebView scale
                        // (pinned by the document's viewport meta) 1 CSS px = 1 dp.
                        Modifier.height(cssPxToDp(heightState.heightCssPx).dp)
                    } else {
                        Modifier.defaultMinSize(minHeight = 22.dp)
                    },
                ),
            factory = { context ->
                runCatching {
                    MathWebView(context).also { view ->
                        view.overScrollMode = View.OVER_SCROLL_NEVER
                        view.onHeightChanged = heightState::onHeightReported
                        view.onProcessGone = {
                            val recover = Runnable {
                                heightState.resetHeight()
                                if (recoveryAttempt < 1) {
                                    recoveryAttempt += 1
                                } else {
                                    degradedToSource = true
                                }
                            }
                            if (view.isAttachedToWindow) {
                                view.post(recover)
                            } else {
                                Handler(Looper.getMainLooper()).post(recover)
                            }
                        }
                    }
                }.getOrElse { error ->
                    runCatching { Log.e("MathWebView", "Failed to create MathWebView", error) }
                    CrashLogStore.recordNonFatal("MathWebView", error)
                    Handler(Looper.getMainLooper()).post { degradedToSource = true }
                    View(context)
                }
            },
            update = { view ->
                val mathView = view as? MathWebView ?: return@AndroidView
                // The factory runs only when the Android view is created, so
                // re-point the callback at the live holder and reset the height
                // for the new spec BEFORE rendering the replacement document.
                mathView.onHeightChanged = heightState::onHeightReported
                heightState.onRender(spec)
                mathView.render(spec)
            },
            onRelease = { view ->
                val mathView = view as? MathWebView ?: return@AndroidView
                mathView.onProcessGone = null
                mathView.destroy()
            },
        )
    }
}
