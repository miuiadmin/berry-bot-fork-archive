package app.hapi.companion.feature.terminal

import android.app.Application
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The terminal's segmented controls (input mode + direct key pages inside the
 * expandable drawer) carry Tab semantics, and sticky Ctrl/Alt carry Switch
 * semantics with ToggleableState.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class TerminalSegmentedSemanticsTest {
    @get:Rule val compose = createComposeRule()

    private fun mount() {
        val state = mutableStateOf(
            TerminalUiState(
                status = TerminalStatus.Connected,
                session = TerminalSessionUi(loaded = true, active = true),
                snapshot = TerminalEmulator().snapshot(),
                fontSizeSp = 13,
            ),
        )
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                TerminalInputArea(state.value, onWrite = {})
            }
        }
        compose.waitForIdle()
    }

    private fun assertTab(label: String, selected: Boolean) {
        val node = compose.onNodeWithText(label).assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab))
        if (selected) node.assertIsSelected() else node.assertIsNotSelected()
    }

    @Test
    fun `the input mode's options are tabs, and only the showing one is selected`() {
        mount()
        compose.onNodeWithTag("terminal-drawer-toggle").performClick()
        compose.waitForIdle()
        assertTab("Direct", selected = true)
        assertTab("Command", selected = false)

        compose.onNodeWithText("Command").performClick()
        compose.waitForIdle()
        assertTab("Command", selected = true)
        assertTab("Direct", selected = false)
    }

    @Test
    fun `the direct key pages are tabs, and the chosen page is the selected one`() {
        mount()
        compose.onNodeWithTag("terminal-drawer-toggle").performClick()
        compose.waitForIdle()
        assertTab("Control", selected = true)
        assertTab("Navigation", selected = false)
        assertTab("Shell", selected = false)
        assertTab("Symbols", selected = false)

        compose.onNodeWithText("Shell").performClick()
        compose.waitForIdle()
        assertTab("Control", selected = false)
        assertTab("Shell", selected = true)
    }

    @Test
    fun `sticky Ctrl and Alt keys expose Switch role and ToggleableState`() {
        mount()
        compose.onNodeWithTag("terminal-key-ctrl")
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Switch))
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.ToggleableState, ToggleableState.Off))
        compose.onNodeWithTag("terminal-key-alt")
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Switch))
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.ToggleableState, ToggleableState.Off))

        compose.onNodeWithTag("terminal-key-ctrl").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("terminal-key-ctrl")
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.ToggleableState, ToggleableState.On))
        compose.onNodeWithTag("terminal-modifier-chip").assertExists()

        // Toggling Alt clears Ctrl (mutually exclusive sticky modifiers).
        compose.onNodeWithTag("terminal-key-alt").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("terminal-key-ctrl")
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.ToggleableState, ToggleableState.Off))
        compose.onNodeWithTag("terminal-key-alt")
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.ToggleableState, ToggleableState.On))
    }
}
