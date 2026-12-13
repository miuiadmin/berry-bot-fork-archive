package app.hapi.companion.feature.toasts

import app.hapi.protocol.wire.HubToastLink
import app.hapi.protocol.wire.PendingRequest
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SummaryPatching
import app.hapi.protocol.wire.SyncEvent

internal object HubToasts {
    const val KeyPrefix = "hub-toast:"
    private const val DuplicateWindowMs = 2_500L
    private const val ReadyGroupingMs = 12_000L
    private const val MaxRecent = 128
    private val InputTitle = Regex("""^(.+)\s+needs your input$""")

    enum class Kind(val actionable: Boolean = false, val requestKind: String? = null) {
        Reply,
        Ready,
        Permission(true, SummaryPatching.KIND_PERMISSION),
        Input(true, SummaryPatching.KIND_INPUT),
        TaskCompleted,
        TaskFailed(true),
        ScheduledNotSent(true),
        DeletedTaskPromptTaken,
        PausedTaskPromptTaken,
        Other,
    }

    fun inputAgent(title: String): String? = InputTitle.matchEntire(title)?.groupValues?.get(1)?.trim()

    fun kindOf(trimmedTitle: String): Kind = when (trimmedTitle) {
        "Ready for input" -> Kind.Ready
        "Permission Request" -> Kind.Permission
        "Task completed" -> Kind.TaskCompleted
        "Task failed" -> Kind.TaskFailed
        "Scheduled message not sent" -> Kind.ScheduledNotSent
        "Deleted task prompt was taken" -> Kind.DeletedTaskPromptTaken
        "Paused task prompt was taken" -> Kind.PausedTaskPromptTaken
        else -> if (inputAgent(trimmedTitle) != null) Kind.Input else Kind.Other
    }

    data class Destination(val sessionId: String, val requestKind: String? = null, val exactRequestId: String? = null)

    fun destinationFor(toast: SyncEvent.Toast, hubUrl: String?): Destination? {
        val link = HubToastLink.parse(toast.data.url, hubUrl)
        val sessionId = toast.data.sessionId.takeIf { it.isNotBlank() } ?: link?.sessionId ?: return null
        val kind = kindOf(toast.data.title.trim()).requestKind
        val requestId = if (kind == null) null else toast.data.requestId?.trim()?.takeIf(String::isNotEmpty)
            ?: link?.takeIf { it.sessionId == sessionId }?.requestId
        return Destination(sessionId, kind, requestId)
    }

    /** The summary list is capped; a sole visible match may hide more requests of that kind. */
    fun resolveRequest(destination: Destination, detail: Session?, summary: SessionSummary?): String? {
        val kind = destination.requestKind ?: return null
        destination.exactRequestId?.let { return it }
        val full = detail?.takeIf {
            it.id == destination.sessionId && (summary == null || it.agentStateVersion >= summary.agentStateVersion)
        }
        val pending = if (full != null) {
            if (!full.active) return null
            SummaryPatching.computePendingRequests(full.agentState, full.updatedAt, cap = Int.MAX_VALUE)
        } else {
            if (summary == null || summary.id != destination.sessionId || !summary.active ||
                summary.pendingRequestsCount != summary.pendingRequests.size
            ) return null
            summary.pendingRequests
        }
        return uniquePendingId(pending, kind)
    }

    private fun uniquePendingId(pending: List<PendingRequest>, kind: String): String? =
        pending.filter { HubToastLink.requestKind(it.tool) == kind }.singleOrNull()?.id?.takeIf(String::isNotBlank)

    fun readyKey(sessionId: String): String = "${KeyPrefix}ready:$sessionId"

    data class Accepted(val kind: Kind, val destination: Destination?, val key: String) {
        val sessionId: String? get() = destination?.sessionId
    }
    private data class Signature(val sessionId: String?, val exactId: String?, val title: String, val body: String)

    /** Hub-screen lifetime: one routine card per chat; distinct actionable request IDs never coalesce. */
    class Policy {
        private val recent = LinkedHashMap<Signature, Long>()
        private val replies = LinkedHashMap<String, Long>()

        fun acceptReply(reply: HubNoticeEvent.Reply, currentChatId: String?, nowMs: Long): Accepted? {
            if (reply.sessionId == currentChatId) return null
            replies.remove(reply.sessionId)
            replies[reply.sessionId] = nowMs
            if (replies.size > MaxRecent) replies.remove(replies.keys.first())
            return Accepted(Kind.Reply, Destination(reply.sessionId), readyKey(reply.sessionId))
        }

        fun accept(
            toast: SyncEvent.Toast,
            currentChatId: String?,
            nowMs: Long,
            hubUrl: String? = null,
            resolveRequest: (Destination) -> String? = { it.exactRequestId },
        ): Accepted? {
            val title = toast.data.title.trim()
            if (title.isEmpty()) return null
            val kind = kindOf(title)
            val destination = destinationFor(toast, hubUrl)?.let {
                if (it.requestKind == null || it.exactRequestId != null) it else it.copy(exactRequestId = resolveRequest(it))
            }
            val sessionId = destination?.sessionId
            if (kind == Kind.Ready && sessionId != null) {
                if (sessionId == currentChatId) return null
                // A ready toast a few seconds after a final row should not replace its readable preview.
                if (replies[sessionId]?.let { nowMs - it < ReadyGroupingMs } == true) return null
            }

            val exactId = destination?.exactRequestId
            val signature = if (exactId != null) Signature(sessionId, exactId, "", "")
                else Signature(sessionId, null, title, toast.data.body.trim())
            recent.entries.removeAll { nowMs - it.value >= DuplicateWindowMs }
            if (signature in recent) return null
            recent[signature] = nowMs
            if (recent.size > MaxRecent) recent.remove(recent.keys.first())

            val key = when {
                kind == Kind.Ready && sessionId != null -> readyKey(sessionId)
                exactId != null -> key("request", sessionId.orEmpty(), exactId)
                else -> key("event", sessionId.orEmpty(), title, signature.body)
            }
            return Accepted(kind, destination, key)
        }
    }

    private fun key(type: String, vararg values: String): String =
        values.joinToString(separator = "", prefix = "$KeyPrefix$type:") { "${it.length}:$it" }
}
