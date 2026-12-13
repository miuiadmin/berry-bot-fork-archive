package app.hapi.companion.ui.components

import android.os.Build
import android.os.SystemClock
import android.view.accessibility.AccessibilityManager
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.FastOutLinearInEasing
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.ProvidableCompositionLocal
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.focus.focusRequester
import androidx.compose.foundation.focusable
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.dismiss
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import app.hapi.companion.R
import app.hapi.companion.ui.theme.BerrySurfaceSpec
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapiTokens
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Local notices and foreground Hub notifications share a single host. */
val LocalHapiToasts: ProvidableCompositionLocal<HapiToastHostState> = staticCompositionLocalOf { HapiToastHostState() }

const val HAPI_TOAST_DURATION_MS: Long = 6_000

private val ToastMaxWidth = 384.dp
private val ToastLiftAway = 32.dp
private val ToastPullOpen = 44.dp
private const val MaxWaitingToasts = 8
private const val MaxReviewToasts = 16
private const val MaxOverflowSources = 4
private const val KeyboardAttentionMs = 30_000L
private const val TouchExplorationTimeoutMs = 20_000L
private const val MaxRecommendedTimeoutMs = 120_000L

class HapiToastAction(val label: String, val onClick: () -> Unit)

/** Durable source of alerts after the bounded per-notice details are full. */
class HapiToastOverflowSource(val scopeKey: String, val onOpen: () -> Unit)

enum class HapiToastPriority { Routine, Normal, Actionable }

enum class HapiToastGlyph { Message, Attention, Completed }

/**
 * A key groups copies of the **same** notice / action destination, including inside recovery.
 * Replacement resets a normal notice's duration. An actionable keeps its turn, so repeated
 * updates to one notice cannot prevent the next actionable from appearing. Null means persistent.
 * [onOpen] is for a conversation destination and enables the handle and downward gesture.
 * [onClick] retains the existing local notice tap-to-close behavior (including the stop notice).
 * The optional inline action normally closes first; the stop action updates its notice in place.
 */
class HapiToastWords(
    val title: String,
    val body: String = "",
    val key: String? = null,
    val durationMs: Long? = HAPI_TOAST_DURATION_MS,
    val action: HapiToastAction? = null,
    val actionDismisses: Boolean = true,
    val priority: HapiToastPriority = HapiToastPriority.Normal,
    val onOpen: (() -> Unit)? = null,
    val dismissOnTap: Boolean = true,
    val onClick: () -> Unit = {},
    val glyph: HapiToastGlyph? = null,
    val overflowSource: HapiToastOverflowSource? = null,
)

class HapiToastUp(val id: String, val words: HapiToastWords)

/** What times a toast's stay (the web's `setTimeout`): the app's runs on the main dispatcher; a test's is turned by hand. */
fun interface HapiToastTimer {
    /** Runs [action] once [delayMs] have passed, unless what this returns is called first. */
    fun after(delayMs: Long, action: () -> Unit): () -> Unit

    companion object {
        private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

        /** The app's. */
        val Main: HapiToastTimer = HapiToastTimer { delayMs, action ->
            val timer = scope.launch {
                delay(delayMs)
                action()
            }
            timer::cancel
        }
    }
}

/** One visible slot, a bounded priority queue, and a separate user-controlled recovery surface. */
@Stable
class HapiToastHostState(
    private val timer: HapiToastTimer = HapiToastTimer.Main,
    private val nowMs: () -> Long = SystemClock::uptimeMillis,
) {
    private val lock = Any()
    private var nextId = 0L
    private val waiting = mutableListOf<HapiToastUp>()
    private var activeTimer: Timer? = null
    private var remainingMs: Long? = null
    private var recommendedMs: Long? = null
    private var recommend: (HapiToastWords) -> Long? = { it.durationMs }
    private var foreground = true
    private var keyboardFocused = false
    private var keyboardBudgetMs = KeyboardAttentionMs
    private var touched: HapiToastUp? = null
    private var replacement: HapiToastUp? = null
    private var hideOnRelease = false

    private class Timer(val startedMs: Long, val attention: Boolean, var cancel: () -> Unit = {})

    internal class OverflowGroup(val source: HapiToastOverflowSource?, val count: Int)

    private var visible by mutableStateOf<HapiToastUp?>(null)
    internal val current: HapiToastUp? get() = visible
    val toasts: List<HapiToastUp> get() = listOfNotNull(current)

    // The stop notice should neither occupy an actionable slot nor be an overflow eviction victim.
    internal var parked by mutableStateOf<HapiToastUp?>(null)
        private set
    private val recovery = mutableStateListOf<HapiToastUp>()
    internal val reviewNotices: List<HapiToastUp> get() = recovery.toList()
    private val overflow = mutableStateListOf<OverflowGroup>()
    internal val overflowGroups: List<OverflowGroup> get() = overflow.toList()
    internal var reviewing by mutableStateOf(false)
        private set
    internal val canReview: Boolean get() = parked != null || recovery.isNotEmpty() || overflow.isNotEmpty()

    fun show(words: HapiToastWords): String = synchronized(lock) {
        val id = words.key?.let { "named:$it" } ?: "toast-${++nextId}"
        val incoming = HapiToastUp(id, words)
        val active = visible
        val pendingIndex = waiting.indexOfFirst { it.id == id }
        val recoveryIndex = recovery.indexOfFirst { it.id == id }
        when {
            active?.id == id -> if (touched === active) replacement = incoming else replace(active, incoming)
            parked?.id == id -> parked = incoming
            recoveryIndex >= 0 -> recovery[recoveryIndex] = incoming
            active != null && words.durationMs == null && words.priority != HapiToastPriority.Actionable -> {
                if (pendingIndex >= 0) waiting.removeAt(pendingIndex)
                park(incoming)
            }
            pendingIndex >= 0 -> waiting[pendingIndex] = incoming
            active == null -> activate(incoming)
            else -> enqueue(incoming)
        }
        preemptForActionable()
        id
    }

    private fun enqueue(toast: HapiToastUp) {
        waiting += toast
        if (waiting.size <= MaxWaitingToasts) return
        // Prefer dropping routine/normal transients. When only actionables are queued, retain
        // their FIFO order and move the newcomer to Review; continuous arrivals cannot displace
        // notices that have been waiting their turn. Never silently evict a persistent notice.
        val drop = waiting.filter { it.words.priority != HapiToastPriority.Actionable }
            .minWithOrNull(compareBy<HapiToastUp> { it.words.durationMs == null }.thenBy { it.words.priority }) ?: toast
        waiting.remove(drop)
        if (drop.words.priority == HapiToastPriority.Actionable || drop.words.durationMs == null) recover(drop)
    }

    private fun recover(toast: HapiToastUp) {
        recovery.add(0, toast)
        if (recovery.size <= MaxReviewToasts) return
        val older = recovery.removeAt(recovery.lastIndex)
        val source = older.words.overflowSource?.takeIf { candidate ->
            overflow.count { it.source != null } < MaxOverflowSources || overflow.any { it.source?.scopeKey == candidate.scopeKey }
        }
        val index = overflow.indexOfFirst { it.source?.scopeKey == source?.scopeKey }
        if (index < 0) {
            overflow += OverflowGroup(source, 1)
        } else {
            val count = overflow[index].count
            overflow[index] = OverflowGroup(source, if (count == Int.MAX_VALUE) count else count + 1)
        }
    }

    private fun park(toast: HapiToastUp) {
        parked?.let(::recover)
        parked = toast
    }

    private fun preemptForActionable(): Boolean {
        val active = visible ?: return false
        if (!foreground || touched != null || (keyboardFocused && keyboardBudgetMs > 0L)) return false
        if (active.words.durationMs != null && active.words.priority != HapiToastPriority.Routine) return false
        val index = waiting.indexOfFirst { it.words.priority == HapiToastPriority.Actionable }
        if (index < 0) return false
        if (active.words.durationMs == null) park(active)
        activate(waiting.removeAt(index))
        return true
    }

    private fun replace(previous: HapiToastUp, next: HapiToastUp) {
        val keepTurn = previous.words.durationMs != null && next.words.durationMs != null &&
            ((previous.words.priority == HapiToastPriority.Actionable && next.words.priority == HapiToastPriority.Actionable) ||
                waiting.any { it.words.priority == HapiToastPriority.Actionable })
        activate(next, keepTurn = keepTurn)
    }

    private fun activate(toast: HapiToastUp?, keepTurn: Boolean = false) {
        stopTimer()
        touched = null
        replacement = null
        hideOnRelease = false
        keyboardFocused = false
        if (!keepTurn) {
            keyboardBudgetMs = KeyboardAttentionMs
            recommendedMs = toast?.words?.let(recommend)
            remainingMs = recommendedMs
        }
        visible = toast
        schedule()
    }

    private fun stopTimer() {
        val scheduled = activeTimer ?: return
        activeTimer = null
        scheduled.cancel()
        val elapsed = (nowMs() - scheduled.startedMs).coerceAtLeast(0L)
        if (scheduled.attention) keyboardBudgetMs = (keyboardBudgetMs - elapsed).coerceAtLeast(0L)
        else remainingMs = remainingMs?.minus(elapsed)?.coerceAtLeast(0L)
    }

    private fun schedule() {
        if (!foreground || touched != null || activeTimer != null) return
        val attention = keyboardFocused && keyboardBudgetMs > 0L
        val duration = (if (attention) keyboardBudgetMs else remainingMs ?: return).coerceAtLeast(0L)
        val scheduled = Timer(nowMs(), attention)
        activeTimer = scheduled
        scheduled.cancel = timer.after(duration) {
            synchronized(lock) {
                if (activeTimer !== scheduled) return@synchronized
                activeTimer = null
                if (attention) {
                    keyboardBudgetMs = 0L
                    resumeScheduling()
                } else {
                    // A modal recovery dialog can cover the strip; alerts which time out behind
                    // it are still available in that dialog instead of expiring unseen.
                    if (reviewing) visible?.takeIf { it.words.priority == HapiToastPriority.Actionable }?.let(::recover)
                    promote()
                }
            }
        }
    }

    private fun resumeScheduling() {
        if (!preemptForActionable()) schedule()
    }

    private fun promote() {
        val next = waiting.maxByOrNull { it.words.priority }
        val paused = parked
        if (paused != null && !reviewing && next?.words?.priority != HapiToastPriority.Actionable) {
            parked = null
            activate(paused)
        } else {
            waiting.remove(next)
            activate(next)
        }
        preemptForActionable()
    }

    internal fun setForeground(value: Boolean) = synchronized(lock) {
        if (foreground == value) return
        foreground = value
        if (value) resumeScheduling() else stopTimer()
    }

    internal fun setRecommendedTimeout(timeout: (HapiToastWords) -> Long?) = synchronized(lock) {
        recommend = timeout
        val current = visible ?: return
        val updated = timeout(current.words) ?: return
        val previous = recommendedMs ?: return
        // Honour new accessibility settings without restarting elapsed time, and don't take away
        // time that has already been promised when the user changes settings during a notice.
        if (updated > previous) {
            stopTimer()
            recommendedMs = updated
            remainingMs = remainingMs?.plus(updated - previous)
            schedule()
        }
    }

    internal fun setKeyboardFocus(toast: HapiToastUp, focused: Boolean) = synchronized(lock) {
        if (visible !== toast || focused == keyboardFocused) return
        stopTimer()
        keyboardFocused = focused
        resumeScheduling()
    }

    internal fun beginTouch(toast: HapiToastUp): Boolean = synchronized(lock) {
        if (visible !== toast || touched != null) return false
        touched = toast
        stopTimer()
        true
    }

    internal fun endTouch(toast: HapiToastUp) = synchronized(lock) {
        if (touched !== toast) return
        touched = null
        val next = replacement
        when {
            hideOnRelease -> promote()
            next != null -> replace(toast, next)
        }
        resumeScheduling()
    }

    /** Only the card the user actually touched can open or execute an action. */
    internal fun interact(toast: HapiToastUp, dismiss: Boolean, action: () -> Unit = {}): Boolean {
        synchronized(lock) {
            if (visible !== toast) return false
            if (dismiss) promote()
        }
        action()
        return true
    }

    internal fun interactWithReview(toast: HapiToastUp, dismiss: Boolean, action: () -> Unit = {}): Boolean {
        synchronized(lock) {
            if (parked !== toast && toast !in recovery) return false
            if (dismiss) {
                if (parked === toast) parked = null else recovery.remove(toast)
            }
        }
        action()
        return true
    }

    internal fun setReviewOpen(open: Boolean) = synchronized(lock) {
        reviewing = open && canReview
        if (!reviewing && visible == null && parked != null) promote()
    }

    internal fun openOverflow(group: OverflowGroup): Boolean {
        val open = synchronized(lock) { group.source?.takeIf { group in overflow }?.onOpen } ?: return false
        open()
        return true
    }

    internal fun clearOverflow(group: OverflowGroup) = synchronized(lock) { overflow.remove(group) }

    fun dismissId(id: String) = synchronized(lock) {
        waiting.removeAll { it.id == id }
        recovery.removeAll { it.id == id }
        if (parked?.id == id) parked = null
        if (visible?.id == id) promote()
    }

    fun dismiss(key: String) = dismissId("named:$key")

    internal fun dismissMatching(deferWhileTouching: Boolean = false, matches: (String) -> Boolean) = synchronized(lock) {
        waiting.removeAll { it.words.key?.let(matches) == true }
        recovery.removeAll { it.words.key?.let(matches) == true }
        overflow.removeAll { it.source?.scopeKey?.let(matches) == true }
        if (parked?.words?.key?.let(matches) == true) parked = null
        if (visible?.words?.key?.let(matches) == true) {
            if (deferWhileTouching && touched != null) hideOnRelease = true else promote()
        }
    }

    fun dismissAll() = synchronized(lock) {
        waiting.clear()
        recovery.clear()
        overflow.clear()
        parked = null
        reviewing = false
        activate(null)
    }
}

@Composable
fun HapiToastHost(state: HapiToastHostState, modifier: Modifier = Modifier) {
    ObserveToastAttention(state)
    val active = state.current
    val canReview = state.canReview
    val reducedMotion = rememberReducedMotion()
    // A queued successor replaces the contents of this one animated slot. The review button
    // is not another toast: it remains accessible under continuous actionable traffic.
    Column(
        modifier = modifier
            .fillMaxWidth()
            .windowInsetsPadding(WindowInsets.statusBars.union(WindowInsets.displayCutout).only(WindowInsetsSides.Top))
            .padding(top = 16.dp, start = 12.dp, end = 12.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        if (reducedMotion) {
            if (active != null) key(active) {
                FloatingToastCard(active, state, interactive = true, modifier = Modifier.fillMaxWidth())
            }
        } else {
            AnimatedVisibility(
                visible = active != null,
                modifier = Modifier.fillMaxWidth(),
                enter = slideInVertically(
                    animationSpec = BerrySurfaceSpec.iosOverlaySpring(dampingRatio = 0.80f, stiffness = 420f),
                    initialOffsetY = { -it - 48 },
                ) + fadeIn(animationSpec = tween(160)),
                exit = slideOutVertically(
                    animationSpec = tween(200, easing = FastOutLinearInEasing),
                    targetOffsetY = { -it - 48 },
                ) + fadeOut(animationSpec = tween(160)),
            ) {
                var last by remember { mutableStateOf<HapiToastUp?>(null) }
                if (active != null && active !== last) SideEffect { last = active }
                val displayed = active ?: last
                if (displayed != null) key(displayed) {
                    FloatingToastCard(displayed, state, interactive = active != null, modifier = Modifier.fillMaxWidth())
                }
            }
        }
        if (canReview) {
            val tokens = MaterialTheme.hapiTokens
            val surface = BerrySurfaceSpec.elevatedSurface(tokens)
            Box(
                Modifier
                    .padding(top = if (active != null) 4.dp else 0.dp)
                    .heightIn(min = 48.dp)
                    .clip(BerrySurfaceSpec.FloatingShape)
                    .background(surface)
                    .border(0.5.dp, BerrySurfaceSpec.whisperRim(tokens), BerrySurfaceSpec.FloatingShape)
                    .clickable(role = Role.Button) { state.setReviewOpen(true) }
                    .testTag("toast-review")
                    .semantics { liveRegion = LiveRegionMode.Polite }
                    .padding(horizontal = 16.dp, vertical = 8.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = stringResource(R.string.toast_recovery_review),
                    style = MaterialTheme.typography.labelLarge,
                    color = toastContrastInk(tokens.link, tokens.fg, surface, 4.5f),
                )
            }
        }
    }
    if (state.reviewing) {
        if (canReview) ToastReviewDialog(state)
        else SideEffect { state.setReviewOpen(false) }
    }
}

@Composable
private fun ObserveToastAttention(state: HapiToastHostState) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val context = LocalContext.current
    val accessibility = remember(context) { context.getSystemService(AccessibilityManager::class.java) }
    DisposableEffect(state, lifecycle, accessibility) {
        fun updateTimeout() = state.setRecommendedTimeout { words ->
            words.durationMs?.let { original ->
                val platform = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    // Every visible card exposes an accessibility dismiss action.
                    val icons = if (words.glyph != null || words.onOpen != null) AccessibilityManager.FLAG_CONTENT_ICONS else 0
                    accessibility?.getRecommendedTimeoutMillis(
                        original.coerceIn(0L, Int.MAX_VALUE.toLong()).toInt(),
                        AccessibilityManager.FLAG_CONTENT_TEXT or AccessibilityManager.FLAG_CONTENT_CONTROLS or icons,
                    )?.toLong() ?: original
                } else original
                // Touch exploration is Android's supported screen-reader signal, not Compose
                // focus. Ensure extra reading time even on pre-29 or a service with default timings.
                val exploration = if (accessibility?.isTouchExplorationEnabled == true) TouchExplorationTimeoutMs else 0L
                maxOf(original, exploration, platform.coerceAtMost(MaxRecommendedTimeoutMs))
            }
        }
        val touchExploration = AccessibilityManager.TouchExplorationStateChangeListener { updateTimeout() }
        val enabled = AccessibilityManager.AccessibilityStateChangeListener { updateTimeout() }
        val observer = LifecycleEventObserver { _, _ ->
            // Re-read Android's settings on resume, including timeout changes made while away.
            updateTimeout()
            state.setForeground(lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))
        }
        updateTimeout()
        state.setForeground(lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))
        lifecycle.addObserver(observer)
        accessibility?.addTouchExplorationStateChangeListener(touchExploration)
        accessibility?.addAccessibilityStateChangeListener(enabled)
        onDispose {
            state.setForeground(false)
            lifecycle.removeObserver(observer)
            accessibility?.removeTouchExplorationStateChangeListener(touchExploration)
            accessibility?.removeAccessibilityStateChangeListener(enabled)
            state.setRecommendedTimeout { it.durationMs }
        }
    }
}

@Composable
private fun ToastReviewDialog(state: HapiToastHostState) {
    val close = { state.setReviewOpen(false) }
    HapiAlertDialog(
        onDismissRequest = close,
        title = { Text(stringResource(R.string.toast_recovery_review)) },
        content = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                state.parked?.let { toast -> key(toast.id) { ToastReviewEntry(toast, state, close) } }
                for (group in state.overflowGroups) key(group.source?.scopeKey) {
                    Text(
                        text = pluralStringResource(
                            if (group.source != null) R.plurals.toast_recovery_more_from_source else R.plurals.toast_recovery_more,
                            group.count, group.count,
                        ),
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    if (group.source != null) {
                        ToastReviewButton(
                            label = stringResource(R.string.toast_recovery_open_sessions),
                            onClick = { if (state.openOverflow(group)) close() },
                        )
                    }
                    ToastReviewButton(
                        label = stringResource(R.string.toast_recovery_clear_reminder),
                        primary = false,
                        onClick = { state.clearOverflow(group) },
                    )
                }
                for (toast in state.reviewNotices) key(toast.id) { ToastReviewEntry(toast, state, close) }
            }
        },
    )
}

@Composable
private fun ToastReviewEntry(toast: HapiToastUp, state: HapiToastHostState, close: () -> Unit) {
    val words = toast.words
    val tokens = MaterialTheme.hapiTokens
    Column(
        modifier = Modifier.fillMaxWidth().border(0.5.dp, tokens.divider, BerrySurfaceSpec.ControlShape)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        ToastWords(words.title, words.body, "toast-review-entry", Modifier.fillMaxWidth(), compact = false)
        words.onOpen?.let { open ->
            ToastReviewButton(
                label = stringResource(R.string.floating_toast_open_chat),
                onClick = { if (state.interactWithReview(toast, dismiss = true, open)) close() },
                modifier = Modifier.testTag("toast-review-open"),
            )
        }
        words.action?.let { action ->
            ToastReviewButton(
                label = action.label,
                onClick = { if (state.interactWithReview(toast, words.actionDismisses, action.onClick)) close() },
            )
        }
        ToastReviewButton(
            label = stringResource(R.string.floating_toast_dismiss),
            primary = false,
            onClick = {
                state.interactWithReview(toast, dismiss = true) {
                    if (words.onOpen == null && words.dismissOnTap) words.onClick()
                }
            },
        )
    }
}

@Composable
private fun ToastReviewButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    primary: Boolean = true,
) {
    val tokens = MaterialTheme.hapiTokens
    val fill = if (primary) tokens.button else tokens.secondaryBg
    Box(
        modifier.fillMaxWidth().heightIn(min = 48.dp)
            .clip(BerrySurfaceSpec.ControlShape)
            .background(fill)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(label, style = MaterialTheme.typography.labelLarge, color = if (primary) tokens.buttonText else tokens.fg)
    }
}

@Composable
private fun FloatingToastCard(
    toast: HapiToastUp,
    state: HapiToastHostState,
    interactive: Boolean,
    modifier: Modifier,
) {
    val cardFocus = remember { FocusRequester() }
    val words = toast.words
    val tokens = MaterialTheme.hapiTokens
    val surface = BerrySurfaceSpec.elevatedSurface(tokens)
    val shape = BerrySurfaceSpec.FloatingShape
    val corner = BerrySurfaceSpec.FloatingCorner
    val haptics = rememberHapiHaptics()
    val reducedMotion = rememberReducedMotion()
    val scope = rememberCoroutineScope()
    val open = words.onOpen
    val click = open ?: words.onClick.takeIf { words.dismissOnTap }
    var dragOffset by remember { mutableFloatStateOf(0f) }
    var settle by remember { mutableStateOf<Job?>(null) }
    val gestures = if (!interactive) Modifier else Modifier.pointerInput(toast, reducedMotion, haptics) {
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            if (!state.beginTouch(toast)) return@awaitEachGesture
            settle?.cancel()
            dragOffset = 0f
            var travel = Offset.Zero
            var dragged = false
            var hadMultiplePointers = false
            var target = ToastGesture.None
            var committed = false
            val upPx = min(size.height / 3f, ToastLiftAway.toPx())
            val downPx = ToastPullOpen.toPx()
            try {
                while (true) {
                    val event = awaitPointerEvent(PointerEventPass.Initial)
                    val pointer = event.changes.firstOrNull { it.id == down.id }
                    if (event.changes.count { it.pressed || it.previousPressed } > 1) hadMultiplePointers = true
                    if (hadMultiplePointers) {
                        event.changes.forEach { it.consume() }
                        target = ToastGesture.None
                    } else if (pointer != null && pointer.pressed) {
                        travel += pointer.position - pointer.previousPosition
                        val distance = travel.getDistance()
                        val slop = viewConfiguration.touchSlop
                        if (dragged || distance > slop) {
                            dragged = true
                            pointer.consume() // Cancel any tap, including one starting over the inline action.
                            val y = travel.y * ((distance - slop).coerceAtLeast(0f) / distance.coerceAtLeast(1f))
                            dragOffset = if (abs(travel.y) > abs(travel.x)) {
                                if (open != null) y.coerceIn(-2 * upPx, 2 * downPx) else y.coerceIn(-2 * upPx, 0f)
                            } else 0f
                            val next = when {
                                dragOffset < -upPx -> ToastGesture.Dismiss
                                dragOffset > downPx -> ToastGesture.Open
                                else -> ToastGesture.None
                            }
                            if (next != target && next != ToastGesture.None) haptics.gestureThreshold()
                            target = next
                        }
                    }
                    if (event.changes.none { it.pressed }) {
                        if (pointer == null || pointer.isConsumed) target = ToastGesture.None
                        if (dragged) pointer?.consume()
                        // Native clickable handles true taps during Main before we release the queue lock.
                        awaitPointerEvent(PointerEventPass.Final)
                        break
                    }
                }
                committed = when (target) {
                    ToastGesture.Dismiss -> state.interact(toast, dismiss = true)
                    ToastGesture.Open -> open != null && state.interact(toast, dismiss = true, action = open)
                    ToastGesture.None -> false
                }
            } finally {
                if (!committed && dragOffset != 0f) {
                    settle = settleBack(scope, dragOffset, reducedMotion) { dragOffset = it }
                }
                state.endTouch(toast)
            }
        }
    }
    Box(modifier, contentAlignment = Alignment.TopCenter) {
        Box(
            Modifier
                .widthIn(max = ToastMaxWidth)
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .then(gestures)
                .then(if (interactive) {
                    // The card/inline action share keyboard focus. TalkBack has its own virtual
                    // focus, which is handled by Android's accessibility timeout above.
                    Modifier.onFocusChanged { state.setKeyboardFocus(toast, it.hasFocus) }.focusGroup().focusRequester(cardFocus).focusable()
                } else Modifier)
                .offset { IntOffset(0, dragOffset.roundToInt()) }
                .drawWithCache {
                    softShadow(surface, corner, BerrySurfaceSpec.shadowAmbient(tokens), 18.dp, 8.dp)
                }
                .clip(shape)
                .background(surface, shape)
                .border(0.5.dp, BerrySurfaceSpec.whisperRim(tokens), shape)
                .then(if (interactive && click != null) {
                    Modifier.clickable(
                        interactionSource = null,
                        indication = null,
                        onClickLabel = stringResource(if (open != null) R.string.floating_toast_open_chat else R.string.floating_toast_dismiss),
                        role = Role.Button,
                    ) { state.interact(toast, dismiss = true, click) }
                } else Modifier)
                .testTag("toast")
                .semantics(mergeDescendants = true) {
                    if (interactive) {
                        liveRegion = LiveRegionMode.Polite
                        dismiss { state.interact(toast, dismiss = true) }
                    } else hideFromAccessibility()
                },
        ) {
            Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                Row(
                    Modifier.padding(horizontal = 13.dp).height(IntrinsicSize.Max).testTag("toast-inner"),
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    words.glyph?.let { glyph ->
                        Icon(
                            imageVector = when (glyph) {
                                HapiToastGlyph.Message -> HapiIcons.Message
                                HapiToastGlyph.Attention -> HapiIcons.ToolAlertTriangle
                                HapiToastGlyph.Completed -> HapiIcons.Check
                            },
                            contentDescription = null,
                            tint = toastContrastInk(
                                if (glyph == HapiToastGlyph.Attention) tokens.badgeWarningText else tokens.hint,
                                tokens.fg, surface, 3f,
                            ),
                            modifier = Modifier.padding(top = 13.dp).size(18.dp),
                        )
                    }
                    ToastWords(words.title, words.body, "toast", Modifier.weight(1f), compact = true)
                    words.action?.takeIf { interactive }?.let { action ->
                        val ink = toastContrastInk(tokens.link, tokens.fg, tokens.subtleBg.compositeOver(surface), 4.5f)
                        ToastWord(action.label, { state.interact(toast, words.actionDismisses, action.onClick) }, ink, tokens.subtleBg, "toast")
                    }
                }
                if (open != null) {
                    Box(
                        Modifier.padding(bottom = 7.dp).size(width = 30.dp, height = 3.dp)
                            .background(toastContrastInk(tokens.hint, tokens.fg, surface, 3f), CircleShape)
                            .testTag("toast-handle"),
                    )
                }
            }
        }
    }
}

private enum class ToastGesture { None, Dismiss, Open }

internal fun toastContrastInk(preferred: Color, foreground: Color, surface: Color, minimumRatio: Float): Color {
    val background = surface.luminance()
    val ink = preferred.compositeOver(surface).luminance()
    val ratio = (max(background, ink) + 0.05f) / (min(background, ink) + 0.05f)
    return if (ratio >= minimumRatio) preferred else foreground
}

/** Legacy in-chat banner; it keeps its close mark, click behavior and inline action. */
@Composable
internal fun HapiToastCard(
    title: String,
    body: String,
    actionLabel: String?,
    onAction: (() -> Unit)?,
    onDismiss: () -> Unit,
    onClick: () -> Unit,
    tag: String,
    modifier: Modifier = Modifier,
) {
    val tokens = MaterialTheme.hapiTokens
    val shape = BerrySurfaceSpec.FloatingShape
    val corner = BerrySurfaceSpec.FloatingCorner
    Box(
        contentAlignment = Alignment.TopCenter,
        modifier = modifier
            .widthIn(max = ToastMaxWidth)
            .fillMaxWidth()
            .drawWithCache {
                softShadow(
                    fill = tokens.dialogBg,
                    cornerRadius = corner,
                    shadowColor = Color.Black.copy(alpha = if (tokens.isDark) 0.32f else 0.10f),
                    blur = 18.dp,
                    offsetY = 8.dp,
                )
            }
            .clip(shape)
            .background(tokens.dialogBg, shape)
            .border(0.5.dp, BerrySurfaceSpec.whisperRim(tokens), shape)
            .drawWithCache { drawFrostedGlassRim(cornerRadius = corner, isDark = tokens.isDark) }
            .clickable(interactionSource = null, indication = null, onClick = onClick)
            .testTag(tag)
            .semantics { liveRegion = LiveRegionMode.Polite },
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 13.dp).height(IntrinsicSize.Max).testTag("$tag-inner"),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            ToastWords(title, body, tag, Modifier.weight(1f), compact = false)
            if (actionLabel != null && onAction != null) {
                ToastWord(actionLabel, onAction, tokens.link, tokens.subtleBg, tag)
            }
            Text(
                text = "x",
                style = HapiTypography.wholeLines(HapiTypography.caption),
                color = tokens.hint,
                modifier = Modifier.padding(vertical = 13.dp).testTag("$tag-close"),
            )
        }
    }
}

@Composable
private fun ToastWords(title: String, body: String, tag: String, modifier: Modifier, compact: Boolean) {
    val tokens = MaterialTheme.hapiTokens
    Column(modifier.padding(vertical = 13.dp).testTag("$tag-words")) {
        Text(
            text = title,
            style = HapiTypography.wholeLines(MaterialTheme.typography.bodyMedium).copy(fontWeight = FontWeight.SemiBold),
            color = tokens.fg,
            maxLines = if (compact) 2 else Int.MAX_VALUE,
            overflow = if (compact) TextOverflow.Ellipsis else TextOverflow.Clip,
            modifier = Modifier.testTag("$tag-title"),
        )
        Spacer(Modifier.height(4.dp))
        if (body.isNotEmpty()) {
            Text(
                text = body,
                style = HapiTypography.wholeLines(HapiTypography.caption),
                color = toastContrastInk(tokens.hint, tokens.fg, BerrySurfaceSpec.elevatedSurface(tokens), 4.5f),
                maxLines = if (compact) 3 else Int.MAX_VALUE,
                overflow = if (compact) TextOverflow.Ellipsis else TextOverflow.Clip,
                modifier = Modifier.testTag("$tag-body"),
            )
        }
    }
}

/**
 * Brings a card back that was lifted too little to be taken away, unless another
 * drag cancels it first.
 */
private fun settleBack(
    scope: CoroutineScope,
    from: Float,
    reducedMotion: Boolean,
    set: (Float) -> Unit,
): Job = scope.launch {
    animate(
        initialValue = from,
        targetValue = 0f,
        animationSpec = HapiMotion.expressiveSpatialDefault(reducedMotion),
    ) { value, _ -> set(value) }
}

/**
 * The toast's word to press (web `rounded-md px-2 py-1 text-xs font-semibold
 * text-[var(--app-link)] hover:bg-[var(--app-subtle-bg)]`): the word's own
 * box is 24 high and 8 from the word on either side, as on the web.
 */
@Composable
private fun ToastWord(label: String, onClick: () -> Unit, ink: Color, pressedBg: Color, tag: String) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    Box(
        contentAlignment = Alignment.TopCenter,
        modifier = Modifier
            .fillMaxHeight()
            .clickable(interactionSource = interaction, indication = null, role = Role.Button, onClick = onClick)
            .testTag("$tag-action")
            .padding(vertical = 13.dp),
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .height(24.dp)
                .clip(RoundedCornerShape(10.dp))
                .background(if (pressed) pressedBg else Color.Transparent)
                .testTag("$tag-word")
                .padding(horizontal = 8.dp),
        ) {
            Text(
                text = label,
                style = HapiTypography.wholeLines(HapiTypography.caption).copy(fontWeight = FontWeight.SemiBold),
                color = ink,
                maxLines = 1,
            )
        }
    }
}
