package app.hapi.companion.ui.components

import android.animation.ValueAnimator
import android.content.Context
import android.database.ContentObserver
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.View
import android.view.Window
import android.view.WindowManager
import androidx.annotation.RequiresApi
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.Easing
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.FiniteAnimationSpec
import androidx.compose.animation.core.InfiniteRepeatableSpec
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogWindowProvider

/**
 * Navigation and popup motion for the native Android client (fork-only):
 *
 * - Page transitions slide horizontally like iOS `UINavigationController`
 *   (push slides the incoming page in from the right while the outgoing page
 *   glides a third to the left; pop reverses it with the dismissed page
 *   sliding off on top) with zero opacity fade.
 * - Dialogs and popups strip Android's default fading window animation and
 *   open with a brisk scale spring instead of fading in.
 *
 * Both are skipped when the device asks for reduced motion (P6f): see
 * [LocalReducedMotion] and [rememberReducedMotion].
 */
internal object HapiMotion {
    /** iOS-style ease-out curve (`cubic-bezier(0.32, 0.72, 0, 1)`). */
    val PageEasing: Easing = CubicBezierEasing(0.32f, 0.72f, 0f, 1f)
    const val PAGE_DURATION_MS = 320

    /** Material 3 Expressive fast spatial spring (tactile press, switch travel, small controls). */
    fun <T> expressiveSpatialFast(
        reduced: Boolean = false,
        visibilityThreshold: T? = null,
    ): FiniteAnimationSpec<T> =
        if (reduced) {
            snap()
        } else {
            spring(
                dampingRatio = 0.6f,
                stiffness = 800f,
                visibilityThreshold = visibilityThreshold,
            )
        }

    /** Material 3 Expressive default spatial spring (containers, toast settle-back, predictive pop scale). */
    fun <T> expressiveSpatialDefault(
        reduced: Boolean = false,
        visibilityThreshold: T? = null,
    ): FiniteAnimationSpec<T> =
        if (reduced) {
            snap()
        } else {
            spring(
                dampingRatio = 0.8f,
                stiffness = 380f,
                visibilityThreshold = visibilityThreshold,
            )
        }

    /** Material 3 Expressive default effects spring (critically damped, zero overshoot for alpha/color). */
    fun <T> expressiveEffectsDefault(
        reduced: Boolean = false,
        visibilityThreshold: T? = null,
    ): FiniteAnimationSpec<T> =
        if (reduced) {
            snap()
        } else {
            spring(
                dampingRatio = Spring.DampingRatioNoBouncy,
                stiffness = 1600f,
                visibilityThreshold = visibilityThreshold,
            )
        }

    /** The push/pop slide; [reduced] makes the page arrive and leave in one frame. */
    fun pageOffsetSpec(reduced: Boolean = false): FiniteAnimationSpec<IntOffset> =
        if (reduced) snap() else tween(PAGE_DURATION_MS, easing = PageEasing)

    /** Push: incoming page slides in from the right; no opacity fade. */
    fun pushEnter(reduced: Boolean = false): EnterTransition =
        if (reduced) EnterTransition.None else slideInHorizontally(pageOffsetSpec()) { width -> width }

    /** Push: outgoing page glides left one-third of its width; no opacity fade. */
    fun pushExit(reduced: Boolean = false): ExitTransition =
        if (reduced) ExitTransition.None else slideOutHorizontally(pageOffsetSpec()) { width -> -(width / 3) }

    /** Pop: returning page glides back from one-third left; pure iOS slide, no scale or fade. */
    fun popEnter(reduced: Boolean = false, predictiveBack: Boolean = false): EnterTransition =
        if (reduced) EnterTransition.None else slideInHorizontally(pageOffsetSpec()) { width -> -(width / 3) }

    /** Pop: dismissed page slides off to the right; pure iOS slide, no scale or fade. */
    fun popExit(reduced: Boolean = false, predictiveBack: Boolean = false): ExitTransition =
        if (reduced) ExitTransition.None else slideOutHorizontally(pageOffsetSpec()) { width -> width }

    /** Brisk iOS-style scale spring for dialogs and anchored menus (no fade); instant when [reduced]. */
    fun popupScaleSpec(reduced: Boolean = false): FiniteAnimationSpec<Float> =
        if (reduced) {
            snap()
        } else {
            spring(
                dampingRatio = 0.82f,
                stiffness = 520f,
            )
        }
}

/**
 * Whether the app animates at all. `true` means every page push, dialog spring
 * and endless spinner/spinner-like loop is drawn at its resting frame instead.
 *
 * Set once per composition from the device ([rememberReducedMotion] is what
 * readers use); a test, a preview or a future in-app switch can provide it
 * directly, and the device's own answer still wins — see [rememberReducedMotion].
 */
val LocalReducedMotion = compositionLocalOf { false }

/**
 * The device's own answer: "Remove animations" (or the animator duration
 * scale at 0) in the accessibility settings, and `ValueAnimator` having been
 * switched off system-wide. Watched while the app runs, so flipping the switch
 * in Settings takes effect without a restart.
 */
@Composable
fun rememberSystemReducedMotion(): Boolean {
    val context = LocalContext.current
    var reduced by remember(context) { mutableStateOf(systemReducedMotion(context)) }
    DisposableEffect(context) {
        val resolver = context.contentResolver
        val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) {
                reduced = systemReducedMotion(context)
            }
        }
        resolver.registerContentObserver(
            Settings.Global.getUriFor(Settings.Global.ANIMATOR_DURATION_SCALE),
            false,
            observer,
        )
        // `ValueAnimator.areAnimatorsEnabled()` can also be turned off by the
        // platform; the same setting is what an app can watch for it.
        reduced = systemReducedMotion(context)
        onDispose { resolver.unregisterContentObserver(observer) }
    }
    return reduced
}

/** [Settings.Global.ANIMATOR_DURATION_SCALE] at 0, or animators off system-wide. */
internal fun systemReducedMotion(context: Context): Boolean {
    val scale = Settings.Global.getFloat(
        context.contentResolver,
        Settings.Global.ANIMATOR_DURATION_SCALE,
        1f,
    )
    return scale == 0f || !ValueAnimator.areAnimatorsEnabled()
}

/**
 * What every animation in the app asks: an ancestor's [LocalReducedMotion], or
 * the device's own answer when nothing provided it (a dialog in a test host, a
 * preview). Either says reduced, and the motion is gone.
 */
@Composable
fun rememberReducedMotion(): Boolean = LocalReducedMotion.current || rememberSystemReducedMotion()

/**
 * Hand the device's answer to everything below: the app's root wraps its
 * pages in this once, so [LocalReducedMotion] holds the live value.
 */
@Composable
fun ProvideReducedMotion(content: @Composable () -> Unit) {
    CompositionLocalProvider(LocalReducedMotion provides rememberSystemReducedMotion(), content = content)
}

/**
 * An endless float animation, unless the device asks for reduced motion — then
 * no transition is created at all (not a stopped one: the frame is simply the
 * resting one, [initialValue]) and nothing ticks.
 */
@Composable
fun rememberInfiniteFloat(
    label: String,
    initialValue: Float,
    targetValue: Float,
    animationSpec: InfiniteRepeatableSpec<Float>,
): Float {
    if (rememberReducedMotion()) return initialValue
    val transition = rememberInfiniteTransition(label = label)
    val value by transition.animateFloat(
        initialValue = initialValue,
        targetValue = targetValue,
        animationSpec = animationSpec,
        label = "$label-value",
    )
    return value
}

/**
 * Tailwind's `animate-spin`: a full turn over [periodMillis] in a straight
 * line. At rest (reduced motion) the angle is 0 and the glyph stands still —
 * the state it draws is also said in words beside it.
 */
@Composable
fun rememberSpinnerTurns(label: String, periodMillis: Int = 1_000): Float =
    rememberInfiniteFloat(
        label = label,
        initialValue = 0f,
        targetValue = 360f,
        animationSpec = infiniteRepeatable(tween(periodMillis, easing = LinearEasing)),
    )

/** Tailwind's `animate-pulse`: [from] down to [to] and back; at rest it stays at [from]. */
@Composable
fun rememberPulseAlpha(
    label: String,
    from: Float = 1f,
    to: Float = 0.5f,
    periodMillis: Int = 1_000,
    easing: Easing = LinearEasing,
): Float = rememberInfiniteFloat(
    label = label,
    initialValue = from,
    targetValue = to,
    animationSpec = infiniteRepeatable(tween(periodMillis, easing = easing), RepeatMode.Reverse),
)

/** A loop from 0 to 1 restarted every [periodMillis] (a halo growing, stripes drifting); 0 at rest. */
@Composable
fun rememberLoopFraction(
    label: String,
    periodMillis: Int,
    easing: Easing = LinearEasing,
): Float = rememberInfiniteFloat(
    label = label,
    initialValue = 0f,
    targetValue = 1f,
    animationSpec = infiniteRepeatable(tween(periodMillis, easing = easing)),
)

/**
 * Strips the Android framework's default dialog window animation (which fades
 * the whole window in and out) so Compose's own non-fade scale/slide motion
 * drives the dialog instead. No-op under Robolectric where no dialog window exists.
 */
@Composable
internal fun DisableDialogWindowAnimation() {
    val view = LocalView.current
    SideEffect {
        (view.parent as? DialogWindowProvider)?.window?.setWindowAnimations(0)
    }
}

internal const val DIALOG_BLUR_RADIUS_DP = 18
internal const val DIALOG_BLUR_DIM_AMOUNT = 0f
internal const val DIALOG_FALLBACK_DIM_AMOUNT = 0f

/**
 * Configures the **Berry Design** modal dialog backdrop:
 * - Never darkens the screen (`FLAG_DIM_BEHIND` always cleared, `dimAmount = 0f`).
 * - Extends the dialog window edge-to-edge behind system bars and disables
 *   Android's automatic navigation/status bar contrast scrim so cross-window
 *   blur (`FLAG_BLUR_BEHIND`, 18dp on API 31+ when supported) softens complex
 *   backgrounds uniformly from top to bottom with zero horizontal layering seam.
 *
 * Fully guarded with [runCatching] so Robolectric and quirky OEM window
 * managers never throw.
 */
@Composable
internal fun WebDialogScrim() {
    val view = LocalView.current
    val density = LocalDensity.current
    val blurRadiusPx = remember(density) { with(density) { DIALOG_BLUR_RADIUS_DP.dp.roundToPx() } }
    SideEffect {
        applyWebDialogScrim(view, blurRadiusPx)
    }
}

internal fun applyWebDialogScrim(view: View, blurRadiusPx: Int) {
    runCatching {
        val window = (view.parent as? DialogWindowProvider)?.window ?: return
        configureEdgeToEdgeDialogWindow(window)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            applyWebDialogScrimApi31(window, view.context, blurRadiusPx)
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
            window.setDimAmount(DIALOG_FALLBACK_DIM_AMOUNT)
        }
    }
}

private fun configureEdgeToEdgeDialogWindow(window: Window) {
    runCatching {
        androidx.core.view.WindowCompat.setDecorFitsSystemWindows(window, false)
        @Suppress("DEPRECATION")
        window.statusBarColor = android.graphics.Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = android.graphics.Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val attrs = window.attributes
            if (attrs != null) {
                attrs.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                window.attributes = attrs
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
            window.isStatusBarContrastEnforced = false
        }
    }
}

@RequiresApi(Build.VERSION_CODES.S)
internal fun applyWebDialogScrimApi31(window: Window, context: Context, blurRadiusPx: Int) {
    runCatching {
        val windowManager = window.windowManager
            ?: context.getSystemService(WindowManager::class.java)
        val blurEnabled = windowManager?.isCrossWindowBlurEnabled == true
        applyWindowScrimConfig(window, blurRadiusPx, blurEnabled)
    }.onFailure {
        runCatching {
            window.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
            window.clearFlags(WindowManager.LayoutParams.FLAG_BLUR_BEHIND)
            window.setDimAmount(DIALOG_FALLBACK_DIM_AMOUNT)
        }
    }
}

@RequiresApi(Build.VERSION_CODES.S)
internal fun applyWindowScrimConfig(
    window: Window,
    blurRadiusPx: Int,
    crossWindowBlurEnabled: Boolean,
) {
    window.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
    if (crossWindowBlurEnabled && blurRadiusPx > 0) {
        window.addFlags(WindowManager.LayoutParams.FLAG_BLUR_BEHIND)
        val attrs = window.attributes
        if (attrs != null) {
            attrs.blurBehindRadius = blurRadiusPx
            window.attributes = attrs
        }
        window.setDimAmount(DIALOG_BLUR_DIM_AMOUNT)
    } else {
        window.clearFlags(WindowManager.LayoutParams.FLAG_BLUR_BEHIND)
        val attrs = window.attributes
        if (attrs != null) {
            attrs.blurBehindRadius = 0
            window.attributes = attrs
        }
        window.setDimAmount(DIALOG_FALLBACK_DIM_AMOUNT)
    }
}

/**
 * Springs a dialog or popup from [initialScale] to `1f` on first composition.
 * Under reduced motion the popup is simply at its full size from the first frame.
 */
@Composable
internal fun rememberIosPopupScale(initialScale: Float = 0.92f): Float {
    val reduced = rememberReducedMotion()
    if (reduced) return 1f
    var shown by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { shown = true }
    val scale by animateFloatAsState(
        targetValue = if (shown) 1f else initialScale,
        animationSpec = HapiMotion.popupScaleSpec(),
        label = "ios-popup-scale",
    )
    return scale
}

internal data class IosPopupMotion(
    val scale: Float,
    val translationYPx: Float,
    val alpha: Float,
)

/**
 * Smooth iOS-style floating overlay entrance: vertical slide from the anchor
 * edge ([initialOffsetY] → `0.dp`) paired with a gentle spring scale and fast
 * opacity settle so popups glide in organically instead of snapping.
 */
@Composable
internal fun rememberIosPopupMotion(
    initialScale: Float = 0.93f,
    initialOffsetY: androidx.compose.ui.unit.Dp = (-14).dp,
): IosPopupMotion {
    val reduced = rememberReducedMotion()
    if (reduced) return IosPopupMotion(scale = 1f, translationYPx = 0f, alpha = 1f)
    val density = LocalDensity.current
    val startOffsetPx = remember(density, initialOffsetY) { with(density) { initialOffsetY.toPx() } }
    var shown by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { shown = true }
    val springSpec = app.hapi.companion.ui.theme.BerrySurfaceSpec.iosOverlaySpring<Float>()
    val scale by animateFloatAsState(
        targetValue = if (shown) 1f else initialScale,
        animationSpec = springSpec,
        label = "ios-popup-motion-scale",
    )
    val translationYPx by animateFloatAsState(
        targetValue = if (shown) 0f else startOffsetPx,
        animationSpec = springSpec,
        label = "ios-popup-motion-y",
    )
    val alpha by animateFloatAsState(
        targetValue = if (shown) 1f else 0f,
        animationSpec = tween(durationMillis = 150, easing = FastOutSlowInEasing),
        label = "ios-popup-motion-alpha",
    )
    return IosPopupMotion(scale = scale, translationYPx = translationYPx, alpha = alpha)
}
