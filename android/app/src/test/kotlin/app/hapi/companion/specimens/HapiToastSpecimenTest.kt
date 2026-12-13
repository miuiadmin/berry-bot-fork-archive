package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.components.HapiToastHost
import app.hapi.companion.ui.components.HapiToastAction
import app.hapi.companion.ui.components.HapiToastGlyph
import app.hapi.companion.ui.components.HapiToastHostState
import app.hapi.companion.ui.components.HapiToastPriority
import app.hapi.companion.ui.components.HapiToastTimer
import app.hapi.companion.ui.components.HapiToastWords
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Light/dark specimens for openable, display-only, and queued notifications. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class HapiToastSpecimenTest {
    @get:Rule val compose = createComposeRule()

    private val one = "Session ready"
    private val preview = "Claude Code is waiting in Android conversation."
    private val failed = "Could not cancel — the message is still there"

    @Test fun oneLight() = capture("toast-one", SpecimenTheme.Light) { state ->
        state.show(HapiToastWords(title = one, body = preview, onOpen = {}, glyph = HapiToastGlyph.Message))
    }
    @Test fun oneDark() = capture("toast-one", SpecimenTheme.Dark) { state ->
        state.show(HapiToastWords(title = one, body = preview, onOpen = {}, glyph = HapiToastGlyph.Message))
    }
    @Test fun twoLight() = capture("toast-two", SpecimenTheme.Light) { state ->
        state.show(HapiToastWords(title = one, body = preview, onOpen = {}, glyph = HapiToastGlyph.Message))
        state.show(HapiToastWords(title = "Task completed"))
    }
    @Test fun twoDark() = capture("toast-two", SpecimenTheme.Dark) { state ->
        state.show(HapiToastWords(title = one, body = preview, onOpen = {}, glyph = HapiToastGlyph.Message))
        state.show(HapiToastWords(title = "Task completed"))
    }
    @Test fun failedLight() = capture("toast-failed", SpecimenTheme.Light) { state ->
        state.show(HapiToastWords(title = failed, body = "Failed to fetch"))
    }
    @Test fun failedDark() = capture("toast-failed", SpecimenTheme.Dark) { state ->
        state.show(HapiToastWords(title = failed, body = "Failed to fetch"))
    }

    @Test fun recoveryLight() = capture("toast-recovery", SpecimenTheme.Light, ::showParkedStop)
    @Test fun recoveryDark() = capture("toast-recovery", SpecimenTheme.Dark, ::showParkedStop)

    private fun showParkedStop(state: HapiToastHostState) {
        state.show(HapiToastWords(title = "Stopping", durationMs = null, action = HapiToastAction("Force stop") {}))
        state.show(HapiToastWords(
            title = "Permission request",
            body = "Claude Code needs your approval in Android conversation.",
            onOpen = {},
            priority = HapiToastPriority.Actionable,
            glyph = HapiToastGlyph.Attention,
        ))
    }

    private fun capture(name: String, theme: SpecimenTheme, show: (HapiToastHostState) -> Unit) {
        // A clock that never runs: the toasts stay up for as long as the shot takes.
        val state = HapiToastHostState(HapiToastTimer { _, _ -> {} })
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) { Page(state) }
            }
        }
        compose.waitForIdle()
        show(state)
        compose.waitForIdle()
        compose.captureSpecimen(name, theme)
    }

    /** The toasts where the chat screen puts them: over everything, under the status bar's inset and 16, centred. */
    @Composable
    private fun Page(state: HapiToastHostState) {
        Box(Modifier.fillMaxSize()) {
            // The conversation under them: its header's 64, then the last thing said.
            Column(Modifier.fillMaxSize()) {
                Box(Modifier.fillMaxWidth().height(64.dp))
                Text(
                    "The hub is the always-on relay: it stores sessions and messages, fans out SSE events to clients, " +
                        "and forwards permission decisions back to the CLI.",
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 12.dp),
                )
            }
            HapiToastHost(state, Modifier.align(Alignment.TopCenter))
        }
    }
}
