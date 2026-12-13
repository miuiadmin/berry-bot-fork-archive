package app.hapi.companion.ui.components

import android.annotation.SuppressLint
import android.view.HapticFeedbackConstants
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.SnapSpec
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.SpringSpec
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.assertHeightIsEqualTo
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@SuppressLint("InlinedApi", "NewApi")
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class HapiExpressiveEffectsTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun `expressive spring specs map to Material 3 Expressive physics and snap under reduced motion`() {
        val fast = assertIs<SpringSpec<Float>>(HapiMotion.expressiveSpatialFast<Float>(reduced = false))
        assertEquals(0.6f, fast.dampingRatio)
        assertEquals(800f, fast.stiffness)

        val standard = assertIs<SpringSpec<Float>>(HapiMotion.expressiveSpatialDefault<Float>(reduced = false))
        assertEquals(0.8f, standard.dampingRatio)
        assertEquals(380f, standard.stiffness)

        val effects = assertIs<SpringSpec<Float>>(HapiMotion.expressiveEffectsDefault<Float>(reduced = false))
        assertEquals(Spring.DampingRatioNoBouncy, effects.dampingRatio)
        assertEquals(1600f, effects.stiffness)

        assertIs<SnapSpec<Float>>(HapiMotion.expressiveSpatialFast<Float>(reduced = true))
        assertIs<SnapSpec<Float>>(HapiMotion.expressiveSpatialDefault<Float>(reduced = true))
        assertIs<SnapSpec<Float>>(HapiMotion.expressiveEffectsDefault<Float>(reduced = true))
    }

    @Test
    fun `pop transitions stay pure iOS horizontal slide without scale or fade`() {
        val popEnter = HapiMotion.popEnter(reduced = false).toString()
        val popExit = HapiMotion.popExit(reduced = false).toString()
        val popEnterFlag = HapiMotion.popEnter(reduced = false, predictiveBack = true).toString()
        val popExitFlag = HapiMotion.popExit(reduced = false, predictiveBack = true).toString()

        assertTrue(popEnter.contains("Slide - Slide("), "popEnter must slide: $popEnter")
        assertTrue(popEnter.contains("Fade - null"), "popEnter must not fade: $popEnter")
        assertTrue(popEnter.contains("Scale - null"), "popEnter must not scale: $popEnter")
        assertEquals(popEnter, popEnterFlag, "popEnter must stay pure iOS slide regardless of flag")

        assertTrue(popExit.contains("Slide - Slide("), "popExit must slide: $popExit")
        assertTrue(popExit.contains("Fade - null"), "popExit must not fade: $popExit")
        assertTrue(popExit.contains("Scale - null"), "popExit must not scale: $popExit")
        assertEquals(popExit, popExitFlag, "popExit must stay pure iOS slide regardless of flag")

        assertSame(EnterTransition.None, HapiMotion.popEnter(reduced = true))
        assertSame(ExitTransition.None, HapiMotion.popExit(reduced = true))
    }

    @Test
    fun `dialog scrim never darkens the background and enables seamless edge-to-edge blur when supported`() {
        val window = compose.activity.window
        compose.runOnUiThread {
            window.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
            applyWindowScrimConfig(window, blurRadiusPx = 54, crossWindowBlurEnabled = true)
        }
        assertTrue(
            (window.attributes.flags and WindowManager.LayoutParams.FLAG_BLUR_BEHIND) != 0,
            "FLAG_BLUR_BEHIND must be set when cross-window blur is enabled",
        )
        assertEquals(
            0,
            window.attributes.flags and WindowManager.LayoutParams.FLAG_DIM_BEHIND,
            "FLAG_DIM_BEHIND must stay cleared so dialog backdrop is never darkened",
        )
        assertEquals(54, window.attributes.blurBehindRadius)
        assertEquals(0f, window.attributes.dimAmount)

        compose.runOnUiThread {
            window.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
            applyWindowScrimConfig(window, blurRadiusPx = 54, crossWindowBlurEnabled = false)
        }
        assertEquals(
            0,
            window.attributes.flags and WindowManager.LayoutParams.FLAG_BLUR_BEHIND,
            "FLAG_BLUR_BEHIND must be cleared when cross-window blur is disabled",
        )
        assertEquals(
            0,
            window.attributes.flags and WindowManager.LayoutParams.FLAG_DIM_BEHIND,
            "FLAG_DIM_BEHIND must stay cleared",
        )
        assertEquals(0f, window.attributes.dimAmount)
    }

    @Test
    fun `haptics map semantic cues across API 34, API 30, and API 26 fallbacks safely`() {
        val recorded34 = mutableListOf<Int>()
        val haptics34 = HapiHaptics(dispatch = { recorded34 += it }, sdkInt = 34)
        haptics34.confirm()
        haptics34.reject()
        haptics34.toggle(true)
        haptics34.toggle(false)
        haptics34.tick()
        haptics34.gestureThreshold()
        assertEquals(
            listOf(
                HapticFeedbackConstants.CONFIRM,
                HapticFeedbackConstants.REJECT,
                HapticFeedbackConstants.TOGGLE_ON,
                HapticFeedbackConstants.TOGGLE_OFF,
                HapticFeedbackConstants.SEGMENT_FREQUENT_TICK,
                HapticFeedbackConstants.GESTURE_END,
            ),
            recorded34,
        )

        val recorded30 = mutableListOf<Int>()
        val haptics30 = HapiHaptics(dispatch = { recorded30 += it }, sdkInt = 30)
        haptics30.confirm()
        haptics30.reject()
        haptics30.toggle(true)
        haptics30.tick()
        haptics30.gestureThreshold()
        assertEquals(
            listOf(
                HapticFeedbackConstants.CONFIRM,
                HapticFeedbackConstants.REJECT,
                HapticFeedbackConstants.CLOCK_TICK,
                HapticFeedbackConstants.CLOCK_TICK,
                HapticFeedbackConstants.GESTURE_END,
            ),
            recorded30,
        )

        val recorded26 = mutableListOf<Int>()
        val haptics26 = HapiHaptics(dispatch = { recorded26 += it }, sdkInt = 26)
        haptics26.confirm()
        haptics26.reject()
        haptics26.toggle(false)
        haptics26.tick()
        haptics26.gestureThreshold()
        assertEquals(
            listOf(
                HapticFeedbackConstants.VIRTUAL_KEY,
                HapticFeedbackConstants.LONG_PRESS,
                HapticFeedbackConstants.CLOCK_TICK,
                HapticFeedbackConstants.CLOCK_TICK,
                HapticFeedbackConstants.CLOCK_TICK,
            ),
            recorded26,
        )

        val throwing = HapiHaptics(dispatch = { error("no vibrator") }, sdkInt = 35)
        throwing.confirm()
        throwing.reject()
        throwing.toggle(true)
        throwing.tick()
        throwing.gestureThreshold()
    }

    @Test
    fun `frosted glass rim stops adapt to theme and AGSL helpers fail gracefully`() {
        val darkStops = frostedGlassRimStops(isDark = true)
        val lightStops = frostedGlassRimStops(isDark = false)
        assertTrue(darkStops.size >= 3)
        assertTrue(lightStops.size >= 3)
        assertTrue(darkStops.first().second.alpha > darkStops.last().second.alpha)
        assertNotEquals(darkStops.first().second, lightStops.first().second)

        assertFalse(supportsAgslRuntimeShader(32))
        assertTrue(supportsAgslRuntimeShader(33))
        assertTrue(supportsAgslRuntimeShader(36))

        assertNull(createAgslGlassRimBrushOrNull(widthPx = 0f, heightPx = 100f, isDark = true))
        assertNull(createAgslGlassRimBrushOrNull(widthPx = 100f, heightPx = -1f, isDark = false))
        assertNull(createAgslShaderBrushOrNull("not valid agsl {{{"))
    }

    @Test
    fun `frosted glass rim and AGSL sheen draw cleanly in light and dark themes`() {
        compose.setContent {
            HapiTheme(darkTheme = true, dynamicColor = false) {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Box(
                        Modifier
                            .size(120.dp, 64.dp)
                            .background(Color(0xFF202226))
                            .drawWithCache { drawFrostedGlassRim(cornerRadius = 12.dp, isDark = true) }
                            .testTag("rim-dark"),
                    )
                    Box(
                        Modifier
                            .size(120.dp, 64.dp)
                            .background(Color.White)
                            .drawWithCache { drawAgslGlassSheen(cornerRadius = 12.dp, isDark = false) }
                            .testTag("sheen-light"),
                    )
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("rim-dark").assertIsDisplayed()
        compose.onNodeWithTag("sheen-light").assertIsDisplayed()
    }

    @Test
    fun `buttons preserve exact bounds and switch toggles cleanly with expressive effects`() {
        var buttonClicks = 0
        var actionClicks = 0
        var checked by mutableStateOf(false)

        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(LocalReducedMotion provides false) {
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        HapiButton(
                            label = "Save",
                            onClick = { buttonClicks++ },
                            size = HapiButtonSize.Medium,
                        )
                        ChatActionButton(
                            onClick = { actionClicks++ },
                            prominence = ChatActionProminence.Primary,
                            modifier = Modifier.testTag("expressive-chat-btn"),
                        ) {
                            Text("Allow")
                        }
                        HapiSwitch(
                            checked = checked,
                            onCheckedChange = { checked = it },
                            contentDescription = "Enable expressive mode",
                        )
                    }
                }
            }
        }
        compose.waitForIdle()

        compose.onNodeWithTag("hapi-button")
            .assertIsDisplayed()
            .assertHeightIsEqualTo(36.dp)
            .performClick()
        assertEquals(1, buttonClicks)

        compose.onNodeWithTag("expressive-chat-btn")
            .assertIsDisplayed()
            .assertHeightIsAtLeast(48.dp)
            .performClick()
        assertEquals(1, actionClicks)

        compose.onNode(isToggleable()).assertIsOff().performClick()
        compose.waitForIdle()
        compose.onNode(isToggleable()).assertIsOn()
        assertTrue(checked)
    }
}
