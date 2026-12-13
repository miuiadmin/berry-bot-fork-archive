package app.hapi.protocol.wire

import java.net.URI
import java.net.URLDecoder

/** The only Hub toast deep link Android maps; arbitrary URLs are never opened. */
data class HubToastLink(val sessionId: String, val requestId: String?) {
    companion object {
        private val SessionPath = Regex("""^/sessions/([^/]+)(/.*)?$""")
        private val InputNotificationTools = setOf("request_user_input", "AskUserQuestion", "ask_user_question", "CursorAskQuestion")

        /** `hub/src/notifications/inputRequest.ts` uses a narrower taxonomy than the list badge. */
        fun requestKind(tool: String): String = if (tool.removePrefix("functions.") in InputNotificationTools) {
            SummaryPatching.KIND_INPUT
        } else {
            SummaryPatching.KIND_PERMISSION
        }

        fun parse(url: String, hubUrl: String?): HubToastLink? {
            val uri = runCatching { URI(url) }.getOrNull() ?: return null
            if (uri.isAbsolute || uri.rawAuthority != null) {
                val hub = hubUrl?.let { runCatching { URI(it) }.getOrNull() } ?: return null
                if (!uri.hasOrigin(hub)) return null
            }
            val path = SessionPath.matchEntire(uri.rawPath ?: return null) ?: return null
            // Query decoding treats plus as a space; that rule doesn't apply to the path.
            val sessionId = decode(path.groupValues[1].replace("+", "%2B"))
                ?.takeIf { it.isNotBlank() && '/' !in it && !it.any(Char::isISOControl) } ?: return null
            // A link to a different session surface doesn't name a pending request on the chat.
            val requestIds = if (path.groupValues[2].trimEnd('/').isEmpty()) {
                uri.rawQuery.orEmpty().split('&').mapNotNull { entry ->
                    val (key, value) = entry.split('=', limit = 2).takeIf { it.size == 2 } ?: return@mapNotNull null
                    if (decode(key) == "pendingRequestId" || decode(key) == "requestId") {
                        decode(value)?.trim()?.takeIf { it.isNotEmpty() && !it.any(Char::isISOControl) }
                    } else null
                }.distinct()
            } else emptyList()
            return HubToastLink(sessionId, requestIds.singleOrNull())
        }

        private fun decode(value: String): String? = runCatching { URLDecoder.decode(value, "UTF-8") }.getOrNull()

        private fun URI.hasOrigin(hub: URI): Boolean =
            rawUserInfo == null && host != null && host.equals(hub.host, ignoreCase = true) &&
                (scheme.equals("https", ignoreCase = true) || scheme.equals("http", ignoreCase = true)) &&
                scheme.equals(hub.scheme, ignoreCase = true) && effectivePort() == hub.effectivePort()

        private fun URI.effectivePort(): Int = if (port != -1) port else if (scheme.equals("https", true)) 443 else 80
    }
}
