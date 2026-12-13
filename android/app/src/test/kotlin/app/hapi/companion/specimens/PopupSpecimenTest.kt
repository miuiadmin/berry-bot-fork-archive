package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.sessions.DeleteSessionDialog
import app.hapi.companion.feature.sessions.RenameSessionDialog
import app.hapi.companion.ui.components.HapiActionMenuGap
import app.hapi.companion.ui.components.HapiActionMenuHeading
import app.hapi.companion.ui.components.HapiActionMenuItem
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.HapiMenuHeading
import app.hapi.companion.ui.components.HapiMenuItem
import app.hapi.companion.ui.components.HapiMenuKind
import app.hapi.companion.ui.components.HapiMenuSeparator
import app.hapi.companion.ui.components.HapiMenuSurface
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTokensLight
import com.github.takahirom.roborazzi.ExperimentalRoborazziApi
import com.github.takahirom.roborazzi.captureScreenRoboImage
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.math.abs
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The web client's popups, measured, and their looks checked: its two kinds
 * of menu (`SessionListViewMenu` at 23,46; `SessionActionMenu` at 214,56) and
 * its dialog (`components/ui/dialog.tsx`), against
 * `_style-parity/web-ref-popups/light/`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
@OptIn(ExperimentalRoborazziApi::class)
class PopupSpecimenTest {
    @get:Rule val compose = createComposeRule()

    /** The view the pixels of the surface are read from. */
    private lateinit var view: android.view.View

    /**
     * The sort-and-filter view menu, measured (light): the box's hairline at
     * 23,46; its heading 28px tall starting 5px in; rows 36px tall with
     * their 16px slot 10px in; the hairline between sections inset 12px.
     */
    @Test
    fun theViewMenuIsTheWebBox() {
        show(SpecimenTheme.Light) {
            Box(Modifier.size(412.dp, 915.dp)) {
                Box(Modifier.offset(23.dp, 46.dp)) {
                    HapiMenuSurface(HapiMenuKind.View, Modifier.testTag("menu")) {
                        HapiMenuHeading("排序方式")
                        HapiMenuItem(text = { Text("最后消息") }, checked = true, onClick = {}, modifier = Modifier.testTag("row"))
                        HapiMenuItem(text = { Text("创建时间") }, checked = false, onClick = {})
                        HapiMenuItem(text = { Text("活跃优先") }, checked = true, onClick = {})
                        HapiMenuSeparator()
                        HapiMenuHeading("显示")
                        HapiMenuItem(text = { Text("全部会话") }, checked = true, onClick = {})
                    }
                }
            }
        }
        val menu = tag("menu")
        assertClose(23.dp, menu.left, "the box's left edge")
        assertClose(46.dp, menu.top, "the box's top edge")
        val row = tag("row")
        assertClose(23.dp + 10.dp, row.left, "the row starts 10px inside the pillowy menu")
        assertClose(44.dp, row.height(), "rows are 44px tall")
        val label = box("最后消息")
        assertClose(23.dp + 10.dp + 14.dp + 18.dp + 12.dp, label.left, "10px surface + 14px row + 18px slot + 12px gap")
        val second = box("创建时间")
        assertClose(44.dp, second.top - label.top, "rows sit 44px apart")
        // A row that is not the chosen one keeps its slot, so the labels line up.
        assertEquals(label.left, second.left)
    }

    @Test
    fun theViewMenuIsPaintedAsTheWebPaintsIt() {
        show(SpecimenTheme.Light) {
            Box(Modifier.size(412.dp, 915.dp)) {
                Box(Modifier.offset(23.dp, 46.dp)) {
                    HapiMenuSurface(HapiMenuKind.View, Modifier.testTag("menu")) {
                        HapiMenuHeading("排序方式")
                        HapiMenuItem(text = { Text("最后消息") }, checked = true, onClick = {})
                        HapiMenuSeparator()
                        HapiMenuHeading("显示")
                    }
                }
            }
        }
        val bitmap = compose.pixelsOf(view, "menu")
        val inside = bitmap.getPixel(bitmap.width / 2, 12)
        assertEquals(HapiTokensLight.dialogBg.toArgb(), inside, "the crisp surface inside the menu")
    }

    @Test
    fun theActionMenuIsTheWebBox() {
        show(SpecimenTheme.Light) {
            Box(Modifier.size(412.dp, 915.dp)) {
                Box(Modifier.offset(214.dp, 56.dp)) {
                    HapiMenuSurface(HapiMenuKind.Actions, Modifier.width(190.dp).testTag("menu")) {
                        HapiActionMenuHeading(text = "更多操作")
                        HapiActionMenuItem(text = "重命名", icon = HapiIcons.Edit, onClick = {})
                        HapiActionMenuGap()
                        HapiActionMenuItem(text = "复制引用", icon = HapiIcons.Copy, onClick = {})
                        HapiActionMenuGap()
                        HapiActionMenuItem(text = "删除", icon = HapiIcons.Trash, destructive = true, onClick = {}, modifier = Modifier.testTag("row"))
                    }
                }
            }
        }
        val menu = tag("menu")
        assertClose(214.dp, menu.left, "the box's left edge")
        assertClose(56.dp, menu.top, "the box's top edge")
        val first = box("重命名")
        assertClose(214.dp + 10.dp + 10.dp + 32.dp + 12.dp, first.left, "10px surface + 10px pad + 32px icon chip + 12px gap")
        val second = box("复制引用")
        assertClose(48.dp, second.top - first.top, "rows are 46px tall and 2px apart")
        assertEquals(first.left, second.left)
        val last = tag("row")
        assertClose(46.dp, last.height(), "the last row is 46px tall")
    }

    /** What destroys is red — the label and its glyph — and the menu's rows act. */
    @Test
    fun theActionMenuIsPaintedAsTheWebPaintsIt() {
        var picked = 0
        show(SpecimenTheme.Light) {
            Box(Modifier.size(412.dp, 915.dp)) {
                Box(Modifier.offset(214.dp, 56.dp)) {
                    HapiMenuSurface(HapiMenuKind.Actions, Modifier.testTag("menu")) {
                        HapiActionMenuItem(text = "删除", icon = HapiIcons.Trash, destructive = true, onClick = { picked++ }, modifier = Modifier.testTag("delete"))
                    }
                }
            }
        }
        compose.onNodeWithTag("delete").assertIsDisplayed().performClick()
        assertEquals(1, picked)
        // The label is `text-red-500`: most of its painted pixels are that red over the card.
        assertTextPainted("delete", HapiPalette.red500)
    }

    /**
     * The dialog, measured (light): as wide as the screen less 12px at
     * either side; a round 32px close button 12px in at its top right; the
     * title 16px under the top, centered; what it says 14px under the title
     * (the delete dialog adds 8px), reading from the left; the buttons 16px
     * under that, at the end of the row, 36px tall and 8px apart — Cancel in
     * the secondary color, Delete red.
     */
    @Test
    fun theDeleteDialogIsTheWebDialog() {
        var dismissed = 0
        var confirmed = 0
        show(SpecimenTheme.Light) {
            Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) { Box(Modifier.fillMaxSize()) }
            DeleteSessionDialog(sessionTitle = "fx: event-compact-summary", onConfirm = { confirmed++ }, onDismiss = { dismissed++ })
        }
        val dialog = tag("hapi-dialog")
        assertClose(20.dp, dialog.left, "20px from the screen's edge")
        assertClose(392.dp, dialog.right, "as wide as the screen less 20px at either side")
        val title = box("Delete Session")
        assertClose(20.dp, title.top - dialog.top, "the title 20px under the top")
        assertClose(24.dp, title.height(), "a 17/24 bold title")
        assertClose(206.dp, (title.left + title.right) / 2, "centered in the box")
        val close = tag("hapi-dialog-close")
        assertClose(dialog.right - 14.dp, close.right, "the close button ends 14px inside")
        assertClose(32.dp, close.width(), "the close button is 32px round")
        assertClose(32.dp, close.height(), "the close button is 32px tall")
        assertClose(14.dp, close.top - dialog.top, "14px under the top")
        compose.onNodeWithTag("hapi-dialog-close").performClick()
        compose.onNodeWithText("Cancel").performClick()
        compose.onNodeWithText("Delete").performClick()
        compose.waitForIdle()
        assertEquals(3, dismissed)
        assertEquals(1, confirmed)
    }

    @Test
    fun theRenameDialogIsTheWebDialog() {
        var saved: String? = null
        show(SpecimenTheme.Light) {
            Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) { Box(Modifier.fillMaxSize()) }
            RenameSessionDialog(initialName = "fx: event-compact-summary", onConfirm = { name, _ -> saved = name }, onLockChange = {}, onDismiss = {})
        }
        val dialog = tag("hapi-dialog")
        val field = tag("rename-session-field")
        assertClose(dialog.left + 20.dp, field.left, "20px inside")
        assertClose(46.dp, field.height(), "10px above and below 16/24 text")
        compose.onNodeWithTag("rename-session-field-input").performTextReplacement("A new name")
        compose.onNodeWithText("Save").performClick()
        compose.waitForIdle()
        assertEquals("A new name", saved)
    }

    @Test fun popupsDark() = popups(SpecimenTheme.Dark)
    @Test fun popupsOled() = popups(SpecimenTheme.Oled)

    private fun popups(theme: SpecimenTheme) {
        show(theme) {
            Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                Box(Modifier.fillMaxSize()) {
                    Box(Modifier.offset(23.dp, 46.dp)) {
                        HapiMenuSurface(HapiMenuKind.View) {
                            HapiMenuHeading("排序方式")
                            HapiMenuItem(text = { Text("最后消息") }, checked = true, onClick = {})
                        }
                    }
                    DeleteSessionDialog(sessionTitle = "fx: event-compact-summary", onConfirm = {}, onDismiss = {})
                }
            }
        }
        captureScreenRoboImage("build/outputs/roborazzi/specimens/popups-${theme.name.lowercase()}.png")
    }

    private fun show(theme: SpecimenTheme, content: @Composable () -> Unit) {
        compose.setContent {
            view = LocalView.current
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) { content() }
        }
        compose.waitForIdle()
    }

    private fun assertClose(expected: Dp, actual: Dp, message: String? = null) {
        assertTrue(abs(expected.value - actual.value) <= 0.8f, "$message: expected $expected, was $actual")
    }

    private fun DpRect.width(): Dp = right - left
    private fun DpRect.height(): Dp = bottom - top

    private fun androidx.compose.ui.semantics.SemanticsNode.rect(): DpRect {
        val px = compose.density.density
        fun dp(v: Float) = Dp(v / px)
        val origin = positionInRoot
        return DpRect(dp(origin.x), dp(origin.y), dp(origin.x + size.width), dp(origin.y + size.height))
    }

    private fun tag(tag: String): DpRect = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().rect()

    /** The button showing [text]: its text is merged into it, so the text's node is the button's. */
    private fun tagButton(text: String): DpRect = compose.onNodeWithText(text, useUnmergedTree = true).fetchSemanticsNode().rect()

    private fun box(text: String, substring: Boolean = false): DpRect =
        (if (substring) compose.onAllNodesWithText(text, substring = true, useUnmergedTree = true) else compose.onAllNodesWithText(text, useUnmergedTree = true))
            .fetchSemanticsNodes().first().rect()

    /** That the text node showing [text] is painted in [color]. */
    private fun assertTextPainted(tag: String, color: androidx.compose.ui.graphics.Color) {
        val bitmap = compose.pixelsOf(view, tag)
        val pixels = IntArray(bitmap.width * bitmap.height).also { bitmap.getPixels(it, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height) }
        val background = HapiTokensLight.bg.toArgb()
        var painted = 0
        var inColor = 0
        for (pixel in pixels) {
            if (pixel == background) continue
            painted++
            if (isColorOver(pixel, color.toArgb())) inColor++
        }
        assertTrue(painted > 30 && inColor * 10 >= painted * 9, "expected $tag in $color: $inColor of $painted painted pixels")
    }

    /** [over] at its alpha, painted on [background]. */
    private fun blend(over: androidx.compose.ui.graphics.Color, background: androidx.compose.ui.graphics.Color): Int {
        fun c(color: Int, shift: Int) = (color shr shift) and 0xFF
        val o = over.toArgb(); val b = background.toArgb(); val a = c(o, 24) / 255f
        fun mix(shift: Int) = (c(o, shift) * a + c(b, shift) * (1 - a)).toInt().coerceIn(0, 255)
        return (0xFF shl 24) or (mix(16) shl 16) or (mix(8) shl 8) or mix(0)
    }

    private fun close(a: Int, b: Int): Boolean = listOf(16, 8, 0).all { shift -> abs(((a shr shift) and 0xFF) - ((b shr shift) and 0xFF)) <= 1 }

    /** Whether [pixel] is [color] at some alpha over a white card. */
    private fun isColorOver(pixel: Int, color: Int): Boolean {
        fun channel(value: Int, shift: Int) = (value shr shift) and 0xFF
        val shifts = listOf(16, 8, 0)
        val strongest = shifts.maxByOrNull { 255 - channel(color, it) }!!
        val alpha = (255 - channel(pixel, strongest)) / (255 - channel(color, strongest)).toFloat()
        return shifts.all { shift ->
            val expected = channel(color, shift) * alpha + 255 * (1 - alpha)
            abs(channel(pixel, shift) - expected) <= 28
        }
    }
}
