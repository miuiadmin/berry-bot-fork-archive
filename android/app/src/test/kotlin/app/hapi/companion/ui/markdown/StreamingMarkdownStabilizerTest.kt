package app.hapi.companion.ui.markdown

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class StreamingMarkdownStabilizerTest {

    // ------------------------------------------------- settled passthrough --

    @Test
    fun `settled mode passes source through verbatim with zero side effects`() {
        val raw = "Trailing **unclosed and `code and [link](https://example.org/half\n\n## "
        assertEquals(raw, stabilizeStreamingMarkdown(raw, streaming = false))
    }

    @Test
    fun `empty and plain prose pass through untouched`() {
        assertEquals("", stabilizeStreamingMarkdown(""))
        assertEquals("Simple response text.", stabilizeStreamingMarkdown("Simple response text."))
    }

    // --------------------------------------------------- inline completion --

    @Test
    fun `unclosed inline code backticks close cleanly and bare backticks are withheld`() {
        assertEquals("Run `git status`", stabilizeStreamingMarkdown("Run `git status"))
        assertEquals("Run ``a ` b``", stabilizeStreamingMarkdown("Run ``a ` b"))
        assertEquals("Run ", stabilizeStreamingMarkdown("Run `"))
        assertEquals("Run ", stabilizeStreamingMarkdown("Run ``"))
        assertEquals("Already `closed` ok", stabilizeStreamingMarkdown("Already `closed` ok"))
    }

    @Test
    fun `unclosed bold italic bold-italic and strikethrough close cleanly`() {
        assertEquals("Hello **world**", stabilizeStreamingMarkdown("Hello **world"))
        assertEquals("Hello **world** ", stabilizeStreamingMarkdown("Hello **world "))
        assertEquals("Hello **world**", stabilizeStreamingMarkdown("Hello **world*"))
        assertEquals("Hello ", stabilizeStreamingMarkdown("Hello **"))
        assertEquals("Hello __strong__", stabilizeStreamingMarkdown("Hello __strong"))
        assertEquals("Hello *italic*", stabilizeStreamingMarkdown("Hello *italic"))
        assertEquals("Hello *italic* ", stabilizeStreamingMarkdown("Hello *italic "))
        assertEquals("Hello _italic_", stabilizeStreamingMarkdown("Hello _italic"))
        assertEquals("Hello ***both***", stabilizeStreamingMarkdown("Hello ***both"))
        assertEquals("Hello ***both***", stabilizeStreamingMarkdown("Hello ***both*"))
        assertEquals("Hello ***both***", stabilizeStreamingMarkdown("Hello ***both**"))
        assertEquals("Old ~~removed~~", stabilizeStreamingMarkdown("Old ~~removed"))
        assertEquals("Old ~~removed~~", stabilizeStreamingMarkdown("Old ~~removed~"))
        assertEquals("Old ", stabilizeStreamingMarkdown("Old ~~"))
    }

    @Test
    fun `nested unclosed inline delimiters close in lifo order`() {
        assertEquals(
            "Check **bold and *italic***",
            stabilizeStreamingMarkdown("Check **bold and *italic"),
        )
        assertEquals(
            "Check **the `cursor`**",
            stabilizeStreamingMarkdown("Check **the `cursor"),
        )
        assertEquals(
            "Drop ~~old **bold**~~",
            stabilizeStreamingMarkdown("Drop ~~old **bold"),
        )
    }

    @Test
    fun `common prose punctuation is never misclassified as unclosed markup`() {
        assertEquals("my_snake_case_name", stabilizeStreamingMarkdown("my_snake_case_name"))
        assertEquals("2 * 3 = 6", stabilizeStreamingMarkdown("2 * 3 = 6"))
        assertEquals("Latency ~50ms", stabilizeStreamingMarkdown("Latency ~50ms"))
        assertEquals("""Literal \*star and \`tick""", stabilizeStreamingMarkdown("""Literal \*star and \`tick"""))
        assertEquals("* first item", stabilizeStreamingMarkdown("* first item"))
        assertEquals("arr[0] = value", stabilizeStreamingMarkdown("arr[0] = value"))
    }

    // ------------------------------------------------------- partial links --

    @Test
    fun `partial links degrade to clean label text and partial images are withheld`() {
        assertEquals(
            "Read the guide",
            stabilizeStreamingMarkdown("Read the [guide](https://example.org/docs/str"),
        )
        assertEquals(
            "Read the guide",
            stabilizeStreamingMarkdown("Read the [guide]("),
        )
        assertEquals(
            "Read **guide**",
            stabilizeStreamingMarkdown("Read [**guide](https://example.org/docs"),
        )
        assertEquals(
            "Read guide",
            stabilizeStreamingMarkdown("Read [guide"),
        )
        assertEquals(
            "See ",
            stabilizeStreamingMarkdown("See ![diagram](https://example.org/chart.pn"),
        )
        assertEquals(
            "See ",
            stabilizeStreamingMarkdown("See ![diagram"),
        )
    }

    @Test
    fun `complete links and reference link definitions stay untouched`() {
        val complete = "Read [guide](https://example.org/docs) now."
        assertEquals(complete, stabilizeStreamingMarkdown(complete))

        val refDoc = "Uses [ref] here\n\n[ref]: https://example.org/a"
        assertEquals(refDoc, stabilizeStreamingMarkdown(refDoc))
    }

    // --------------------------------------------- trailing block prefixes --

    @Test
    fun `trailing incomplete block prefixes are withheld until content arrives`() {
        assertEquals("", stabilizeStreamingMarkdown("#"))
        assertEquals("Intro", stabilizeStreamingMarkdown("Intro\n\n## "))
        assertEquals("Intro", stabilizeStreamingMarkdown("Intro\n\n- "))
        assertEquals("- first", stabilizeStreamingMarkdown("- first\n- "))
        assertEquals("Intro", stabilizeStreamingMarkdown("Intro\n\n1. "))
        assertEquals("Intro", stabilizeStreamingMarkdown("Intro\n\n- [x] "))
        assertEquals("Intro", stabilizeStreamingMarkdown("Intro\n\n> "))
        assertEquals("Intro", stabilizeStreamingMarkdown("Intro\n\n> > "))
        assertEquals("Intro", stabilizeStreamingMarkdown("Intro\n\n> [!NOTE]"))
        assertEquals("Intro", stabilizeStreamingMarkdown("Intro\n\n> [!NOTE]\n> "))
        assertEquals("Intro\n\n> [!NOTE]\n> Body", stabilizeStreamingMarkdown("Intro\n\n> [!NOTE]\n> Body"))
    }

    @Test
    fun `partial fence headers and unconfirmed table separator rows are withheld`() {
        assertEquals("Intro", stabilizeStreamingMarkdown("Intro\n\n```"))
        assertEquals("Intro", stabilizeStreamingMarkdown("Intro\n\n```kot"))
        assertEquals("Intro", stabilizeStreamingMarkdown("Intro\n\n~~~py"))
        assertEquals("Intro", stabilizeStreamingMarkdown("Intro\n\n``"))
        assertEquals(
            "| Name | Latency |",
            stabilizeStreamingMarkdown("| Name | Latency |\n| --- | --"),
        )
        assertEquals(
            "| Name | Latency |\n| --- | --- |",
            stabilizeStreamingMarkdown("| Name | Latency |\n| --- | --- |\n|"),
        )
    }

    @Test
    fun `open fenced code blocks with body lines are left untouched`() {
        val liveFence = "Intro\n\n```ts\nconst a = 1\n\nconst b = **not bold"
        assertEquals(liveFence, stabilizeStreamingMarkdown(liveFence))
    }

    @Test
    fun `adversarial repeated open brackets stay linear and do not stall`() {
        val huge = "[".repeat(10_000) + "tail"
        val result = stabilizeStreamingMarkdown(huge)
        assertTrue(result.endsWith("tail"))
    }
}
