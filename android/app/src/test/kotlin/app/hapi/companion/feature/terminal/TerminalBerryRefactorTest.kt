package app.hapi.companion.feature.terminal

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.sp
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * Unit tests for the mobile-first terminal refactor:
 * - Connecting color alpha fix & dark canvas constants
 * - Faint (0.55f alpha) & invisible (transparent fg) SGR rendering
 * - Locked 1.25x line height & includeFontPadding = false
 * - Buffer search matching & highlight span generation
 * - Pinch-to-zoom threshold mapping & single-row quick-bar key order
 * - Four-locale parity for `strings_berry_terminal.xml`
 */
class TerminalBerryRefactorTest {

    @Test
    fun `connecting color has full alpha and dark canvas is fixed dark`() {
        assertEquals(Color(0xFFFBBF24), TerminalConnectingColor)
        assertEquals(1f, TerminalConnectingColor.alpha)
        assertEquals(Color(0xFF0D1117), TerminalCanvasBackground)
    }

    @Test
    fun `faint applies 0_55 alpha and invisible makes foreground transparent`() {
        val faintLine = TerminalSnapshotLine(
            runs = listOf(TerminalRun("dim", TerminalStyle(faint = true))),
            isWrapped = false,
        )
        val faintRendered = buildLineAnnotatedString(faintLine, cursorVisible = false)
        val faintSpan = faintRendered.spanStyles.single().item
        assertEquals(TERMINAL_FAINT_ALPHA, faintSpan.color.alpha, 0.01f)

        val invisibleLine = TerminalSnapshotLine(
            runs = listOf(TerminalRun("secret", TerminalStyle(invisible = true))),
            isWrapped = false,
        )
        val invisibleRendered = buildLineAnnotatedString(invisibleLine, cursorVisible = false)
        assertEquals(Color.Transparent, invisibleRendered.spanStyles.single().item.color)

        // Cursor on an invisible cell still paints a visible block cursor background.
        val invisibleCursor = TerminalSnapshotLine(
            runs = listOf(TerminalRun("x", TerminalStyle(invisible = true), isCursor = true)),
            isWrapped = false,
        )
        val cursorSpan = buildLineAnnotatedString(invisibleCursor, cursorVisible = true).spanStyles.single().item
        assertTrue(cursorSpan.background.alpha == 1f, "cursor block on invisible cell must remain visible")
    }

    @Test
    fun `terminal line style locks 1_25x line height and disables font padding`() {
        for (size in TerminalFontSizes.values) {
            val style = terminalLineTextStyle(size)
            assertEquals(size.sp, style.fontSize)
            assertEquals((size * 1.25f).sp, style.lineHeight)
            assertFalse(
                style.platformStyle?.paragraphStyle?.includeFontPadding ?: true,
                "includeFontPadding must be false for $size sp",
            )
        }
    }

    @Test
    fun `findTerminalMatches finds case-insensitive hits and buildLineAnnotatedString highlights them`() {
        val lines = listOf(
            TerminalSnapshotLine(listOf(TerminalRun("ERROR: fail error", TerminalStyle())), false),
            TerminalSnapshotLine(listOf(TerminalRun("ok line", TerminalStyle())), false),
            TerminalSnapshotLine(listOf(TerminalRun("Error again", TerminalStyle())), false),
        )
        val matches = findTerminalMatches(lines, "error")
        assertEquals(
            listOf(
                TerminalSearchMatch(lineIndex = 0, startChar = 0, endChar = 5),
                TerminalSearchMatch(lineIndex = 0, startChar = 12, endChar = 17),
                TerminalSearchMatch(lineIndex = 2, startChar = 0, endChar = 5),
            ),
            matches,
        )
        assertEquals(emptyList(), findTerminalMatches(lines, ""))

        val annotated = buildLineAnnotatedString(
            line = lines[0],
            cursorVisible = false,
            searchMatches = matches.filter { it.lineIndex == 0 },
            activeSearchMatch = matches[0],
        )
        val activeHighlight = annotated.spanStyles.firstOrNull { it.start == 0 && it.end == 5 && it.item.background.alpha > 0.9f }
        val inactiveHighlight = annotated.spanStyles.firstOrNull { it.start == 12 && it.end == 17 && it.item.background.alpha in 0.2f..0.5f }
        assertTrue(activeHighlight != null, "active search match should receive opaque highlight")
        assertTrue(inactiveHighlight != null, "inactive search match should receive translucent highlight")
    }

    @Test
    fun `pinchFontStepDirection maps thresholds and ignores deadzone`() {
        assertEquals(true, pinchFontStepDirection(1.20f))
        assertEquals(true, pinchFontStepDirection(TERMINAL_PINCH_STEP_UP))
        assertEquals(false, pinchFontStepDirection(0.80f))
        assertEquals(false, pinchFontStepDirection(TERMINAL_PINCH_STEP_DOWN))
        assertNull(pinchFontStepDirection(1.0f))
        assertNull(pinchFontStepDirection(1.08f))
        assertNull(pinchFontStepDirection(0.92f))
    }

    @Test
    fun `compact quick bar exposes the twelve mobile keys in exact order`() {
        assertEquals(
            listOf("Esc", "Tab", "Ctrl", "Alt", "Ctrl+C", "↑", "↓", "←", "→", "|", "/", "-"),
            COMPACT_QUICK_BAR_KEYS.map { it.label },
        )
        assertTrue(COMPACT_QUICK_BAR_KEYS.all { it.description.isNotBlank() })
        assertEquals(MODIFIER_CTRL, COMPACT_QUICK_BAR_KEYS[2].modifier)
        assertEquals(MODIFIER_ALT, COMPACT_QUICK_BAR_KEYS[3].modifier)
    }

    @Test
    fun `strings_berry_terminal xml tables carry identical keys across all four locales`() {
        val resDir = locateResDir()
        val locales = listOf("values", "values-zh-rCN", "values-ja", "values-ru")
        val english = readStringTable(File(resDir, "values/strings_berry_terminal.xml"))
        assertTrue(english.isNotEmpty(), "strings_berry_terminal.xml must not be empty")
        val baseStrings = readStringTable(File(resDir, "values/strings.xml"))
        assertEquals(emptySet(), english.keys.intersect(baseStrings.keys), "new keys must not collide with strings.xml")

        for (dir in locales) {
            val table = readStringTable(File(resDir, "$dir/strings_berry_terminal.xml"))
            assertEquals(english.keys, table.keys, "res/$dir/strings_berry_terminal.xml keys must match values")
            for ((key, value) in table) {
                assertTrue(value.isNotBlank(), "$key in res/$dir/strings_berry_terminal.xml must not be blank")
            }
        }
    }

    private fun locateResDir(): File {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings.xml").isFile) return File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private fun readStringTable(file: File): Map<String, String> {
        val doc = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file)
        val nodes = doc.getElementsByTagName("string")
        val map = LinkedHashMap<String, String>()
        for (i in 0 until nodes.length) {
            val element = nodes.item(i) as Element
            val name = element.getAttribute("name")
            assertTrue(map.put(name, element.textContent) == null, "duplicate key $name in ${file.path}")
        }
        return map
    }
}
