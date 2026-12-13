package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.settings.SpawnDefaultsSection
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.PeerSpawnDefaults
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The "agents" block of the General page as Android draws it next to the web client's own shots
 * (`_style-parity/web-ref-usage/zh-CN-{light,dark}/spawndefaults-*.png`, 2026-12-06, `webref/spawndefaults-shoot.cjs`): the
 * hub's spawn defaults — Claude / Yolo / `sonnet` (the web's stock ones), Codex, and Pi. The same 412 × 915 viewport, in Chinese
 * as on the web; the web's measurements asserted where the two are laid out alike.
 *
 * The block stands at the viewport's top with the page's own margins (12 at the left, 10 at the right, `pl-3 pr-[10px]`); on
 * the app it is the last block of the General page, under the developer mode.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
class SpawnDefaultsSpecimenTest {
    @get:Rule val compose = createComposeRule()

    private val claude = PeerSpawnDefaults(agent = "claude", permissionMode = "yolo", models = mapOf("claude" to "sonnet"))
    private val codex = PeerSpawnDefaults(agent = "codex", permissionMode = "yolo", models = mapOf("codex" to "o3"))
    private val pi = PeerSpawnDefaults(agent = "pi", permissionMode = "default", models = mapOf("pi" to "qwerty"))

    @Test fun agentsLight() = block("spawndefaults-agents", SpecimenTheme.Light, claude)
    @Test fun agentsDark() = block("spawndefaults-agents", SpecimenTheme.Dark, claude)
    @Test fun codexLight() = block("spawndefaults-agents-codex", SpecimenTheme.Light, codex)
    @Test fun piLight() = block("spawndefaults-agents-pi", SpecimenTheme.Light, pi)

    /** Web `agents`, read from the title down: cells 38 tall 8 apart, five to a row (66.4 wide) then two (178), the field 320 × 38. */
    @Test
    fun `the block is the web's measurements from its title down`() {
        block("none", SpecimenTheme.Light, claude, capture = false)
        val title = text("智能体", exact = true)
        assertClose(22.dp, title.left, "section title indented 10dp inside 12dp wrapper")
        val description = text("共用的中心级默认值。")
        assertClose(22.dp, description.left, "description aligns with section title")
        val agy = text("agy")
        assertClose(24.dp, agy.left, "first agent cell left (12 wrapper + 12 card)")
        assertClose(38.dp, agy.bottom - agy.top, "agent cell height")
        val berry = text("berry")
        assertClose(8.dp, berry.left - agy.right, "8 between the cells of a row")
        val copilot = text("copilot")
        assertClose(24.dp, copilot.left, "sixth agent cell left")
        assertClose(46.dp, copilot.top - agy.top, "row pitch")
        compose.onNodeWithText("claude").assertIsSelected()

        val default = text("Default")
        assertClose(24.dp, default.left, "permission cell left")
        assertClose(38.dp, default.bottom - default.top, "permission cell height")
        val acceptEdits = text("Accept Edits")
        assertClose(8.dp, acceptEdits.left - default.right, "8 between the two columns")
        compose.onNodeWithText("Default").assertIsNotSelected()

        val label = text("默认模型", exact = true)
        assertClose(24.dp, label.left, "model label left")
        val field = box("spawn-model-box")
        assertClose(24.dp, field.left, "model field left")
        assertClose(38.dp, field.bottom - field.top, "model field height")
    }

    /** Web `agents-codex` / `agents-pi`: the modes are the agent's own — Codex's four, Pi's none — and the field that agent's model. */
    @Test
    fun `Codex is shown its own four modes and its own model`() {
        block("none", SpecimenTheme.Light, codex, capture = false)
        for (mode in listOf("Default", "Read Only", "Auto", "Yolo")) compose.onNodeWithText(mode)
        assertEquals(0, count("Plan Mode"))
        compose.onNodeWithText("o3")
        compose.onNodeWithText("Yolo").assertIsSelected()
        val read_only = text("Read Only")
        assertBox(read_only, left = 25f + 178f + 8f, top = text("Default").top.value, what = "Codex's second mode, in the second column")
        val last = text("Yolo")
        assertBox(last, left = 25f + 178f + 8f, top = text("Default").top.value + 46f, what = "Codex's fourth mode")
    }

    /** Web `agents-pi`: Pi has no permission modes — the grid is empty and the model's label follows the agent grid directly. */
    @Test
    fun `Pi is shown no permission mode, and its own model`() {
        block("none", SpecimenTheme.Light, pi, capture = false)
        assertEquals(0, count("Default"))
        compose.onNodeWithText("qwerty")
        // The agent grid's last row (three cells), its 12, a hairline, an empty grid's 12, a hairline, the row's 12.
        val label = text("默认模型", exact = true)
        assertBox(label, top = text("zcode").bottom.value + 25f + 25f, what = "the model's label under an empty grid")
    }

    private fun block(name: String, theme: SpecimenTheme, defaults: PeerSpawnDefaults, capture: Boolean = true) {
        compose.setContent {
            Page(theme) {
                Box(Modifier.fillMaxSize().padding(start = 12.dp, end = 10.dp, top = 12.dp)) {
                    SpawnDefaultsSection(defaults, onChange = {})
                }
            }
        }
        compose.waitForIdle()
        if (capture) compose.captureSpecimen(name, theme)
    }

    private fun count(word: String) = compose.onAllNodesWithText(word).fetchSemanticsNodes().size

    private fun text(word: String, exact: Boolean = false) =
        boxOf((if (exact) compose.onNodeWithText(word) else compose.onNodeWithText(word, substring = true)).fetchSemanticsNode())

    private fun box(tag: String) = boxOf(compose.onNodeWithTag(tag).fetchSemanticsNode())

    private fun assertClose(expected: Dp, actual: Dp, what: String, slack: Float = 0.8f) {
        assertTrue(abs(expected.value - actual.value) <= slack, "$what: expected $expected, was $actual")
    }

    private fun assertBox(rect: DpRect, left: Float? = null, top: Float? = null, width: Float? = null, height: Float? = null, what: String, slack: Float = 0.8f) {
        left?.let { assertClose(it.dp, rect.left, "$what left", slack) }
        top?.let { assertClose(it.dp, rect.top, "$what top", slack) }
        width?.let { assertClose(it.dp, rect.right - rect.left, "$what width", slack) }
        height?.let { assertClose(it.dp, rect.bottom - rect.top, "$what height", slack) }
    }

    private fun boxOf(node: androidx.compose.ui.semantics.SemanticsNode): DpRect = with(compose.density) {
        DpRect(
            node.positionInRoot.x.toDp(), node.positionInRoot.y.toDp(),
            (node.positionInRoot.x + node.size.width).toDp(), (node.positionInRoot.y + node.size.height).toDp(),
        )
    }

    @Composable
    private fun Page(theme: SpecimenTheme, content: @Composable () -> Unit) {
        HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
            Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                Box(Modifier.fillMaxSize()) { content() }
            }
        }
    }
}
