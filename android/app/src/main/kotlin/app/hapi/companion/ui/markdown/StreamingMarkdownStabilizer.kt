package app.hapi.companion.ui.markdown

/**
 * Lightweight O(n) stabilizer for in-flight streaming Markdown (modeled after
 * Paseo's `streaming-stabilize.ts`).
 *
 * While an assistant message is actively streaming, raw incomplete syntax at
 * the tail causes jarring layout flicker: half-typed `**bold`, unclosed
 * `` `code ``, partial `[label](https://...` links, lone `#` / `- ` / `>`
 * block prefixes, partial fence headers, and unconfirmed table separator rows.
 *
 * [stabilizeStreamingMarkdown] repairs or withholds only those unfinished tail
 * constructs. When `streaming == false`, callers bypass it completely so
 * settled Markdown renders verbatim with zero side effects.
 */
internal fun stabilizeStreamingMarkdown(source: String, streaming: Boolean): String =
    if (!streaming) source else stabilizeStreamingMarkdown(source)

/**
 * Pure O(n) streaming stabilization pass on [source].
 */
internal fun stabilizeStreamingMarkdown(source: String): String {
    if (source.isEmpty()) return source

    // Phase 1: Single-pass fence scanner.
    // - An incomplete opening fence header on the very last line (no newline yet)
    //   is withheld so partial language info strings don't flicker.
    // - An open fence that already has a newline (code body streaming) is returned
    //   untouched so live CodeBlocks / Mermaid streaming guards stay intact.
    val fenceOutcome = inspectFences(source)
    when (fenceOutcome) {
        is FenceOutcome.OpenWithBody -> return source
        is FenceOutcome.IncompleteHeader -> return trimTrailingLine(source, fenceOutcome.lineStart)
        is FenceOutcome.OutsideFence -> Unit
    }

    // Phase 2: Withhold an incomplete block prefix on the trailing line
    // (lone `#`, `- `, `1. `, `>`, `> [!NOTE]`, nascent fence chars, or
    // unconfirmed table separator row).
    val afterBlockTrim = withholdIncompleteTrailingBlockPrefix(source)
    if (afterBlockTrim.isEmpty()) return ""

    // Phase 3: Stabilize unclosed inline syntax in the active trailing block.
    return stabilizeTrailingInlineBlock(afterBlockTrim)
}

// ── Phase 1: Fence inspection ────────────────────────────────────────────────

private sealed interface FenceOutcome {
    data object OutsideFence : FenceOutcome
    data object OpenWithBody : FenceOutcome
    data class IncompleteHeader(val lineStart: Int) : FenceOutcome
}

private fun inspectFences(source: String): FenceOutcome {
    val n = source.length
    var inFence = false
    var fenceChar = ' '
    var fenceLen = 0
    var pos = 0

    while (pos < n) {
        val nl = source.indexOf('\n', pos)
        val hasNewline = nl >= 0
        val rawEnd = if (hasNewline) nl else n
        val lineEnd = if (rawEnd > pos && source[rawEnd - 1] == '\r') rawEnd - 1 else rawEnd

        var p = pos
        var indent = 0
        while (p < lineEnd && source[p] == ' ' && indent < 4) {
            p += 1
            indent += 1
        }

        if (indent <= 3 && p < lineEnd) {
            val ch = source[p]
            if (!inFence && (ch == '`' || ch == '~')) {
                var runEnd = p
                while (runEnd < lineEnd && source[runEnd] == ch) runEnd += 1
                val runLen = runEnd - p
                if (runLen >= 3) {
                    val infoValid = ch == '~' || !hasCharInRange(source, runEnd, lineEnd, '`')
                    if (infoValid) {
                        if (!hasNewline) {
                            return FenceOutcome.IncompleteHeader(pos)
                        }
                        inFence = true
                        fenceChar = ch
                        fenceLen = runLen
                    }
                }
            } else if (inFence && ch == fenceChar) {
                var runEnd = p
                while (runEnd < lineEnd && source[runEnd] == fenceChar) runEnd += 1
                val runLen = runEnd - p
                if (runLen >= fenceLen && isHorizontalWhitespace(source, runEnd, lineEnd)) {
                    inFence = false
                }
            }
        }

        if (!hasNewline) break
        pos = nl + 1
    }

    return if (inFence) FenceOutcome.OpenWithBody else FenceOutcome.OutsideFence
}

private fun hasCharInRange(text: String, start: Int, end: Int, target: Char): Boolean {
    for (i in start until end) {
        if (text[i] == target) return true
    }
    return false
}

private fun isHorizontalWhitespace(text: String, start: Int, end: Int): Boolean {
    for (i in start until end) {
        val c = text[i]
        if (c != ' ' && c != '\t') return false
    }
    return true
}

// ── Phase 2: Trailing block-prefix withholding ───────────────────────────────

private val NASCENT_FENCE_LINE = Regex("""^[ ]{0,3}(?:`{1,2}|~{1,2})[ \t]*$""")
private val BARE_HEADING_LINE = Regex("""^[ ]{0,3}#{1,6}[ \t]*$""")
private val BARE_UNORDERED_LIST_LINE = Regex("""^[ \t]*[-*+][ \t]*$""")
private val BARE_ORDERED_LIST_LINE = Regex("""^[ \t]*[0-9]{1,9}[.)][ \t]*$""")
private val INCOMPLETE_TASK_LINE = Regex("""^[ \t]*[-*+][ \t]+\[[ xX]?\]?[ \t]*$""")
private val BARE_QUOTE_LINE = Regex("""^[ ]{0,3}(?:>[ \t]*)+$""")
private val INCOMPLETE_CALLOUT_LINE = Regex("""^[ ]{0,3}>[ \t]*\[![A-Za-z]*\]?[ \t]*$""")
private val BARE_TABLE_PIPE_LINE = Regex("""^[ \t]*\|[ \t]*$""")
private val TABLE_SEPARATOR_CANDIDATE = Regex("""^[ \t]*\|?[ \t]*[:\-| \t]+$""")
private val REFERENCE_DEF_LINE = Regex("""^[ ]{0,3}\[[^\]]+\]:[ \t]*\S.*$""")

private fun withholdIncompleteTrailingBlockPrefix(source: String): String {
    val lastNl = source.lastIndexOf('\n')
    val lastLineStart = lastNl + 1
    val lastLine = source.substring(lastLineStart).trimEnd('\r')
    if (lastLine.isEmpty()) return source

    val prevLine = if (lastNl > 0) {
        val prevNl = source.lastIndexOf('\n', lastNl - 1)
        source.substring(prevNl + 1, lastNl).trimEnd('\r')
    } else {
        null
    }

    if (isIncompleteTrailingBlockLine(lastLine, prevLine)) {
        val trimmed = trimTrailingLine(source, lastLineStart)
        // If stripping a bare `> ` exposed an empty callout header `> [!NOTE]` with no body yet, withhold it too.
        if (BARE_QUOTE_LINE.matches(lastLine) && trimmed.isNotEmpty()) {
            val exposedNl = trimmed.lastIndexOf('\n')
            val exposedLine = trimmed.substring(exposedNl + 1).trimEnd('\r')
            if (INCOMPLETE_CALLOUT_LINE.matches(exposedLine)) {
                return trimTrailingLine(trimmed, exposedNl + 1)
            }
        }
        return trimmed
    }
    return source
}

private fun isIncompleteTrailingBlockLine(line: String, previousLine: String?): Boolean {
    if (NASCENT_FENCE_LINE.matches(line)) return true
    if (BARE_HEADING_LINE.matches(line)) return true
    if (BARE_UNORDERED_LIST_LINE.matches(line)) return true
    if (BARE_ORDERED_LIST_LINE.matches(line)) return true
    if (INCOMPLETE_TASK_LINE.matches(line)) return true
    if (BARE_QUOTE_LINE.matches(line)) return true
    if (INCOMPLETE_CALLOUT_LINE.matches(line)) return true
    if (BARE_TABLE_PIPE_LINE.matches(line)) return true
    // Unconfirmed table separator row directly beneath a pipe-bearing header line.
    if (previousLine != null && looksLikeTableHeaderRow(previousLine) && TABLE_SEPARATOR_CANDIDATE.matches(line)) {
        return true
    }
    return false
}

private fun looksLikeTableHeaderRow(line: String): Boolean {
    if ('|' !in line) return false
    // Must contain at least one non-separator cell character (not itself a separator row).
    for (ch in line) {
        if (ch != '|' && ch != '-' && ch != ':' && ch != ' ' && ch != '\t') return true
    }
    return false
}

private fun trimTrailingLine(source: String, lineStart: Int): String {
    if (lineStart <= 0) return ""
    var end = lineStart
    while (end > 0 && (source[end - 1] == '\n' || source[end - 1] == '\r')) {
        end -= 1
    }
    return source.substring(0, end)
}

// ── Phase 3: Inline syntax stabilization ─────────────────────────────────────

private data class OpenDelimiter(
    val marker: String,
    val outIndex: Int,
    var hasContent: Boolean = false,
)

private fun stabilizeTrailingInlineBlock(text: String): String {
    val blockStart = findTrailingBlockStart(text)
    val active = text.substring(blockStart)
    if (active.isEmpty()) return text
    // Do not disturb link reference definition blocks (`[ref]: https://...`).
    if (REFERENCE_DEF_LINE.matches(active.trimEnd('\r', '\n'))) return text

    val stabilized = stabilizeInlineFragment(active)
    if (stabilized == active) return text
    return if (blockStart == 0) stabilized else text.substring(0, blockStart) + stabilized
}

private fun findTrailingBlockStart(text: String): Int {
    // Locate the last blank line (`\n\n` or `\n   \n`).
    var i = text.length - 1
    while (i >= 0) {
        if (text[i] == '\n') {
            var j = i - 1
            while (j >= 0 && (text[j] == ' ' || text[j] == '\t' || text[j] == '\r')) j -= 1
            if (j >= 0 && text[j] == '\n') {
                return i + 1
            }
        }
        i -= 1
    }
    return 0
}

private fun stabilizeInlineFragment(active: String): String {
    val n = active.length
    val out = StringBuilder(n + 8)
    val stack = ArrayDeque<OpenDelimiter>()
    var noRemainingCloseBracket = false
    var i = 0

    while (i < n) {
        val ch = active[i]

        // 1. Backslash escape: pass both chars through untouched.
        if (ch == '\\' && i + 1 < n) {
            out.append(ch).append(active[i + 1])
            markContent(stack)
            i += 2
            continue
        }

        // 2. Inline code spans (exact backtick run length matching).
        if (ch == '`') {
            var runEnd = i
            while (runEnd < n && active[runEnd] == '`') runEnd += 1
            val runLen = runEnd - i
            val closePos = findClosingBacktickRun(active, runEnd, runLen)
            if (closePos >= 0) {
                out.append(active, i, closePos + runLen)
                markContent(stack)
                i = closePos + runLen
            } else {
                // Unclosed inline code running to EOF.
                if (runEnd >= n) {
                    // Bare trailing backticks with no content yet: withhold.
                    i = n
                } else {
                    out.append(active, i, n)
                    if (active[n - 1] == '`') out.append(' ')
                    repeat(runLen) { out.append('`') }
                    markContent(stack)
                    i = n
                }
            }
            continue
        }

        // 3. Links and images: `[label](url...` or `![alt](url...` or unclosed `[label`.
        if (ch == '[' || (ch == '!' && i + 1 < n && active[i + 1] == '[')) {
            val isImage = ch == '!'
            val bracketStart = if (isImage) i + 1 else i
            val precededByWord = !isImage && i > 0 && active[i - 1].isLetterOrDigit()
            if (!precededByWord) {
                val closeBracket = if (noRemainingCloseBracket) -1 else findMatchingCloseBracket(active, bracketStart)
                if (closeBracket < 0) {
                    noRemainingCloseBracket = true
                    if (isImage) {
                        // Withhold partial `![alt...`
                        i = n
                    } else {
                        // Drop raw `[` and let the label text continue through inline stabilization.
                        i = bracketStart + 1
                    }
                    continue
                }
                val afterBracket = closeBracket + 1
                if (afterBracket < n && active[afterBracket] == '(') {
                    val closeParen = findMatchingCloseParen(active, afterBracket)
                    if (closeParen >= 0) {
                        out.append(active, i, closeParen + 1)
                        markContent(stack)
                        i = closeParen + 1
                        continue
                    } else {
                        // Partial `[label](https://...` or `![alt](https://...`:
                        // degrade link to clean label text, withhold partial image.
                        if (!isImage) {
                            val label = active.substring(bracketStart + 1, closeBracket)
                            if (label.isNotEmpty()) {
                                out.append(stabilizeInlineFragment(label))
                                markContent(stack)
                            }
                        }
                        i = n
                        continue
                    }
                }
                if (isImage && afterBracket == n) {
                    i = n
                    continue
                }
            }
            out.append(ch)
            if (!ch.isWhitespace()) markContent(stack)
            i += 1
            continue
        }

        // 4. Strikethrough (`~~`).
        if (ch == '~') {
            if (i + 1 < n && active[i + 1] == '~') {
                val existing = findTopMarkerIndex(stack, "~~")
                if (existing >= 0) {
                    popAt(stack, existing)
                } else {
                    stack.addLast(OpenDelimiter("~~", out.length))
                }
                out.append("~~")
                i += 2
                continue
            }
            // Partial closing `~` at EOF when `~~` is open: complete to `~~`.
            if (i + 1 == n) {
                val existing = findTopMarkerIndex(stack, "~~")
                if (existing >= 0) {
                    popAt(stack, existing)
                    out.append("~~")
                    i = n
                    continue
                }
            }
            out.append(ch)
            markContent(stack)
            i += 1
            continue
        }

        // 5. Asterisk emphasis (`***`, `**`, `*`).
        if (ch == '*') {
            if (isLineStartListBullet(active, i)) {
                out.append(ch)
                i += 1
                continue
            }
            var runEnd = i
            while (runEnd < n && active[runEnd] == '*') runEnd += 1
            val runLen = runEnd - i
            val prevChar = if (i > 0) active[i - 1] else null
            val nextChar = if (runEnd < n) active[runEnd] else null

            // Partial closer at EOF (e.g. `**bold*` or `***bold*` or `***bold**`).
            if (runEnd == n && stack.isNotEmpty()) {
                val top = stack.last()
                if ((top.marker == "**" && runLen == 1) || (top.marker == "***" && (runLen == 1 || runLen == 2))) {
                    stack.removeLast()
                    out.append(top.marker)
                    i = n
                    continue
                }
            }

            when (runLen) {
                3 -> {
                    val idx3 = findTopMarkerIndex(stack, "***")
                    if (idx3 >= 0) {
                        popAt(stack, idx3)
                    } else {
                        val idx2 = findTopMarkerIndex(stack, "**")
                        val idx1 = findTopMarkerIndex(stack, "*")
                        if (idx2 >= 0 && idx1 >= 0) {
                            popAt(stack, maxOf(idx2, idx1))
                            popAt(stack, minOf(idx2, idx1))
                        } else {
                            stack.addLast(OpenDelimiter("***", out.length))
                        }
                    }
                    out.append("***")
                }
                2 -> {
                    val idx2 = findTopMarkerIndex(stack, "**")
                    if (idx2 >= 0) {
                        popAt(stack, idx2)
                    } else {
                        stack.addLast(OpenDelimiter("**", out.length))
                    }
                    out.append("**")
                }
                1 -> {
                    val idx1 = findTopMarkerIndex(stack, "*")
                    val canClose = idx1 >= 0 && prevChar != null && !prevChar.isWhitespace()
                    val canOpen = nextChar != null && !nextChar.isWhitespace()
                    if (canClose) {
                        popAt(stack, idx1)
                    } else if (canOpen) {
                        stack.addLast(OpenDelimiter("*", out.length))
                    } else {
                        markContent(stack)
                    }
                    out.append('*')
                }
                else -> {
                    out.append(active, i, runEnd)
                    markContent(stack)
                }
            }
            i = runEnd
            continue
        }

        // 6. Underscore emphasis (`__`, `_`) with CommonMark intraword protection.
        if (ch == '_') {
            var runEnd = i
            while (runEnd < n && active[runEnd] == '_') runEnd += 1
            val runLen = runEnd - i
            val prevChar = if (i > 0) active[i - 1] else null
            val nextChar = if (runEnd < n) active[runEnd] else null
            val prevIsWord = prevChar != null && prevChar.isLetterOrDigit()
            val nextIsWord = nextChar != null && nextChar.isLetterOrDigit()

            // Partial closer `_` at EOF when `__` is open.
            if (runEnd == n && runLen == 1 && stack.lastOrNull()?.marker == "__" && prevChar != null && !prevChar.isWhitespace()) {
                stack.removeLast()
                out.append("__")
                i = n
                continue
            }

            when (runLen) {
                2 -> {
                    val idx2 = findTopMarkerIndex(stack, "__")
                    val canClose = idx2 >= 0 && !nextIsWord && prevChar != null && !prevChar.isWhitespace()
                    val canOpen = !prevIsWord && (nextChar == null || !nextChar.isWhitespace())
                    if (canClose) {
                        popAt(stack, idx2)
                    } else if (canOpen) {
                        stack.addLast(OpenDelimiter("__", out.length))
                    } else {
                        markContent(stack)
                    }
                    out.append("__")
                }
                1 -> {
                    val idx1 = findTopMarkerIndex(stack, "_")
                    val canClose = idx1 >= 0 && !nextIsWord && prevChar != null && !prevChar.isWhitespace()
                    val canOpen = !prevIsWord && nextChar != null && !nextChar.isWhitespace()
                    if (canClose) {
                        popAt(stack, idx1)
                    } else if (canOpen) {
                        stack.addLast(OpenDelimiter("_", out.length))
                    } else {
                        markContent(stack)
                    }
                    out.append('_')
                }
                else -> {
                    out.append(active, i, runEnd)
                    markContent(stack)
                }
            }
            i = runEnd
            continue
        }

        out.append(ch)
        if (!ch.isWhitespace()) markContent(stack)
        i += 1
    }

    // Close remaining open delimiters in LIFO order, stripping empty ones.
    while (stack.isNotEmpty()) {
        val open = stack.removeLast()
        if (!open.hasContent) {
            val afterMarker = open.outIndex + open.marker.length
            if (afterMarker <= out.length && isHorizontalWhitespace(out, afterMarker, out.length)) {
                out.delete(open.outIndex, out.length)
            }
        } else {
            appendRightFlankingCloser(out, open.marker)
        }
    }

    return out.toString()
}

private fun markContent(stack: ArrayDeque<OpenDelimiter>) {
    for (entry in stack) {
        entry.hasContent = true
    }
}

private fun findTopMarkerIndex(stack: ArrayDeque<OpenDelimiter>, marker: String): Int {
    for (i in stack.lastIndex downTo 0) {
        if (stack[i].marker == marker) return i
    }
    return -1
}

private fun popAt(stack: ArrayDeque<OpenDelimiter>, index: Int) {
    stack.removeAt(index)
}

/**
 * Inserts [marker] right after the last non-whitespace character so CommonMark
 * recognizes it as a valid right-flanking closing delimiter (e.g. `**bold ` ->
 * `**bold** ` rather than literal `**bold **`).
 */
private fun appendRightFlankingCloser(out: StringBuilder, marker: String) {
    var trailing = 0
    while (trailing < out.length) {
        val c = out[out.length - 1 - trailing]
        if (c == ' ' || c == '\t' || c == '\n' || c == '\r') trailing += 1 else break
    }
    if (trailing == 0) {
        out.append(marker)
    } else {
        val insertAt = out.length - trailing
        out.insert(insertAt, marker)
    }
}

private fun isHorizontalWhitespace(sb: StringBuilder, start: Int, end: Int): Boolean {
    for (i in start until end) {
        val c = sb[i]
        if (c != ' ' && c != '\t') return false
    }
    return true
}

/**
 * True when `*` at [index] is an unordered list bullet (`* item`) at the start
 * of a line, so it is never mistaken for an italic opener.
 */
private fun isLineStartListBullet(text: String, index: Int): Boolean {
    if (index + 1 >= text.length || (text[index + 1] != ' ' && text[index + 1] != '\t')) return false
    var p = index - 1
    while (p >= 0 && text[p] != '\n') {
        if (text[p] != ' ' && text[p] != '\t') return false
        p -= 1
    }
    return true
}

private fun findClosingBacktickRun(text: String, start: Int, runLen: Int): Int {
    val n = text.length
    var i = start
    while (i < n) {
        if (text[i] == '`') {
            var end = i
            while (end < n && text[end] == '`') end += 1
            if (end - i == runLen) return i
            i = end
        } else {
            i += 1
        }
    }
    return -1
}

private fun findMatchingCloseBracket(text: String, openIndex: Int): Int {
    val n = text.length
    var depth = 0
    var i = openIndex
    while (i < n) {
        val c = text[i]
        if (c == '\\' && i + 1 < n) {
            i += 2
            continue
        }
        if (c == '`') {
            var runEnd = i
            while (runEnd < n && text[runEnd] == '`') runEnd += 1
            val close = findClosingBacktickRun(text, runEnd, runEnd - i)
            if (close < 0) return -1
            i = close + (runEnd - i)
            continue
        }
        if (c == '[') {
            depth += 1
        } else if (c == ']') {
            depth -= 1
            if (depth == 0) return i
        }
        i += 1
    }
    return -1
}

private fun findMatchingCloseParen(text: String, openIndex: Int): Int {
    val n = text.length
    var depth = 0
    var i = openIndex
    while (i < n) {
        val c = text[i]
        if (c == '\\' && i + 1 < n) {
            i += 2
            continue
        }
        if (c == '\n') return -1
        if (c == '(') {
            depth += 1
        } else if (c == ')') {
            depth -= 1
            if (depth == 0) return i
        }
        i += 1
    }
    return -1
}
