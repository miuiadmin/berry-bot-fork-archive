package app.hapi.protocol.chat

import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.stringOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** The readable part of a settled agent row. Never the transcript's JSON fallback or a token snapshot. */
data class AssistantReplyPreview(val text: String, val streamId: String?)

fun assistantReplyPreview(message: DecryptedMessage): AssistantReplyPreview? {
    val envelope = unwrapRoleWrappedRecordEnvelope(message.content) ?: return null
    if (envelope.role != "agent") return null
    val payload = envelope.content as? JsonObject ?: return null
    val data = payload["data"] as? JsonObject ?: return null
    val dataType = data["type"].stringOrNull
    val isReply = when (payload["type"].stringOrNull) {
        AGENT_MESSAGE_PAYLOAD_TYPE -> dataType == "message"
        "output" -> dataType == "assistant" || dataType == "agy_message"
        else -> false
    }
    if (!isReply || data["live"] == JsonPrimitive(true) || data["hapiUsageScope"].stringOrNull == "imported-history") return null
    val rawText = normalizeAgentRecord(message.id, message.localId, message.createdAt, payload, envelope.meta)
        as? NormalizedMessage.Agent ?: return null
    if (rawText.isSidechain || rawText.parentToolUseId != null) return null
    val text = rawText.content.filterIsInstance<NormalizedAgentContent.Text>()
    // Tool prose and internal events are not replies. Plain text blocks use the same decoding as chat.
    if (text.isEmpty()) return null
    val plain = buildString {
        for (part in text) {
            val parsed = NotifySummaryParser.displayProse(part.text, includeSummary = true)
            val readable = parsed.visibleText.trim().ifEmpty { parsed.summary?.summary.orEmpty().trim() }
            if (readable.isBlank()) continue
            if (isNotEmpty()) append(' ')
            append(readable.take(PreviewInputLimit))
            if (length >= PreviewInputLimit) break
        }
    }.replace(MarkdownLink, "$1")
        .replace(BlockPrefix, "")
        .replace(InlineDecoration, "")
        .replace(Whitespace, " ")
        .trim()
    if (plain.isEmpty()) return null
    val streamId = text.firstNotNullOfOrNull { it.streamId?.takeIf(String::isNotBlank) }
    return AssistantReplyPreview(
        text = if (plain.length <= PreviewLimit) plain else {
            val end = if (plain[PreviewLimit - 1].isHighSurrogate()) PreviewLimit - 1 else PreviewLimit
            "${plain.take(end).trimEnd()}…"
        },
        streamId = streamId,
    )
}

private const val PreviewLimit = 180
private const val PreviewInputLimit = 768
private val MarkdownLink = Regex("""!?\[([^\]\n]+)]\([^\n)]+\)""")
private val BlockPrefix = Regex("""(?m)^[\t ]*(?:#{1,6}[\t ]+|>[\t ]*|[-*+][\t ]+|`{3,}[\w-]*[\t ]*$)""")
private val InlineDecoration = Regex("""\*\*|__|~~|`""")
private val Whitespace = Regex("""[\s\p{Z}\p{Cc}]+""")
