package app.hapi.companion.ui.components

import android.annotation.SuppressLint
import android.os.Build
import android.view.HapticFeedbackConstants
import android.view.View
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalView

/**
 * Semantic haptic feedback mapped to modern Android platform constants
 * (API 30/34+) with clean fallbacks down to API 26.
 *
 * Every platform call is wrapped in [runCatching] so Robolectric hosts and
 * devices without a vibrator stay safe.
 */
@Stable
class HapiHaptics internal constructor(
    private val dispatch: (Int) -> Unit,
    private val sdkInt: Int = Build.VERSION.SDK_INT,
) {
    constructor(view: View) : this(
        dispatch = { constant ->
            kotlin.runCatching { view.performHapticFeedback(constant) }
        },
        sdkInt = Build.VERSION.SDK_INT,
    )

    /** Affirmative action completion (primary buttons, confirmations). */
    fun confirm() = emit(confirmConstant(sdkInt))

    /** Destructive or rejected action feedback. */
    fun reject() = emit(rejectConstant(sdkInt))

    /** Two-state toggle transition feedback. */
    fun toggle(checked: Boolean) = emit(toggleConstant(checked, sdkInt))

    /** Subtle detent tick (secondary actions, jump-to-latest). */
    fun tick() = emit(tickConstant(sdkInt))

    /** Crossing a drag or swipe commit threshold (toast dismiss). */
    fun gestureThreshold() = emit(gestureThresholdConstant(sdkInt))

    private fun emit(constant: Int) {
        runCatching { dispatch(constant) }
    }

    companion object {
        @SuppressLint("InlinedApi")
        internal fun confirmConstant(sdkInt: Int = Build.VERSION.SDK_INT): Int =
            if (sdkInt >= Build.VERSION_CODES.R) {
                HapticFeedbackConstants.CONFIRM
            } else {
                HapticFeedbackConstants.VIRTUAL_KEY
            }

        @SuppressLint("InlinedApi")
        internal fun rejectConstant(sdkInt: Int = Build.VERSION.SDK_INT): Int =
            if (sdkInt >= Build.VERSION_CODES.R) {
                HapticFeedbackConstants.REJECT
            } else {
                HapticFeedbackConstants.LONG_PRESS
            }

        @SuppressLint("InlinedApi")
        internal fun toggleConstant(checked: Boolean, sdkInt: Int = Build.VERSION.SDK_INT): Int =
            if (sdkInt >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                if (checked) HapticFeedbackConstants.TOGGLE_ON else HapticFeedbackConstants.TOGGLE_OFF
            } else {
                HapticFeedbackConstants.CLOCK_TICK
            }

        @SuppressLint("InlinedApi")
        internal fun tickConstant(sdkInt: Int = Build.VERSION.SDK_INT): Int =
            if (sdkInt >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                HapticFeedbackConstants.SEGMENT_FREQUENT_TICK
            } else {
                HapticFeedbackConstants.CLOCK_TICK
            }

        @SuppressLint("InlinedApi")
        internal fun gestureThresholdConstant(sdkInt: Int = Build.VERSION.SDK_INT): Int =
            if (sdkInt >= Build.VERSION_CODES.R) {
                HapticFeedbackConstants.GESTURE_END
            } else {
                HapticFeedbackConstants.CLOCK_TICK
            }
    }
}

@Composable
fun rememberHapiHaptics(): HapiHaptics {
    val view = LocalView.current
    return remember(view) { HapiHaptics(view) }
}
