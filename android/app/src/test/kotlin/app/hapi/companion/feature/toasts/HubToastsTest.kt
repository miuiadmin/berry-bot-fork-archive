package app.hapi.companion.feature.toasts

import app.hapi.protocol.wire.PendingRequest
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SyncEvent
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull

class HubToastsTest {
    private fun toast(
        title: String = "Title",
        body: String = "Body",
        sessionId: String = "",
        url: String = "",
        requestId: String? = null,
    ) = SyncEvent.Toast(data = SyncEvent.Toast.Data(title, body, sessionId, url, requestId))

    @Test
    fun `payload ID wins and a matching Hub link supplies a decoded request ID`() {
        fun permission(url: String, sessionId: String = "", requestId: String? = null) = HubToasts.destinationFor(
            toast("Permission Request", sessionId = sessionId, url = url, requestId = requestId),
            "https://hub.example",
        )
        val link = "https://hub.example:443/sessions/s-2?pendingRequestId=req%2B2#frag"
        assertEquals(HubToasts.Destination("s-2", "permission", "req+2"), permission(link))
        assertEquals(HubToasts.Destination("s-2", "permission", "exact"), permission(link, requestId = "exact"))
        assertEquals(HubToasts.Destination("other", "permission"), permission(link, sessionId = "other"))
        assertEquals(HubToasts.Destination("s-2", "permission"), permission("/sessions/s-2/files?requestId=unrelated"))
        assertEquals(HubToasts.Destination("s-2", "permission"), permission("/sessions/s-2?requestId=one&pendingRequestId=two"))
        assertNull(permission("https://other.example/sessions/s-2?requestId=wrong"))
        assertNull(permission("//hub.example/sessions/s-2"))
        assertNull(permission("/sessions/"))
    }

    @Test
    fun `missing IDs use only a single matching pending request from a complete list`() {
        val permission = HubToasts.Destination("s1", "permission")
        val input = HubToasts.Destination("s1", "input")
        val requests = listOf(PendingRequest("p1", "permission", "Bash", 100), PendingRequest("i1", "input", "AskUserQuestion", 90))
        val summary = SessionSummary("s1", active = true, pendingRequestsCount = 2, pendingRequests = requests)
        assertEquals("p1", HubToasts.resolveRequest(permission, null, summary))
        assertEquals("i1", HubToasts.resolveRequest(input, null, summary))
        val wrappedInput = summary.copy(pendingRequests = listOf(requests[0], PendingRequest("cur", "permission", "functions.CursorAskQuestion", 100)))
        assertEquals("cur", HubToasts.resolveRequest(input, null, wrappedInput))
        assertEquals("p1", HubToasts.resolveRequest(permission, null, wrappedInput))
        assertNull(HubToasts.resolveRequest(permission, null, summary.copy(pendingRequestsCount = 7)))
        assertNull(HubToasts.resolveRequest(permission, null, summary.copy(
            pendingRequestsCount = 3,
            pendingRequests = requests + PendingRequest("p2", "permission", "Edit", 101),
        )))
        assertNull(HubToasts.resolveRequest(permission, null, summary.copy(active = false)))
        assertEquals("exact", HubToasts.resolveRequest(permission.copy(exactRequestId = "exact"), null, null))
    }

    @Test
    fun `routine replies and ready group by session while real scheduled notifications stay visible`() {
        val policy = HubToasts.Policy()
        val ready = toast(title = " Ready for input ", url = "/sessions/s1?sidebar=hidden")
        val reply = HubNoticeEvent.Reply("s1", "Finished with tests")
        assertNull(policy.accept(ready, currentChatId = "s1", nowMs = 0))
        assertNull(policy.acceptReply(reply, currentChatId = "s1", nowMs = 0))
        val fallback = assertNotNull(policy.accept(ready, "s-other", 1))
        assertEquals(fallback.key, policy.acceptReply(reply, "s-other", 2)?.key)
        assertNull(policy.accept(ready, "s-other", 3))
        assertNotEquals(fallback.key, policy.acceptReply(reply.copy(sessionId = "s-other"), null, 4)?.key)
        assertEquals(fallback.key, policy.accept(ready, null, 12_002)?.key)
        val scheduled = mapOf(
            "Scheduled message not sent" to HubToasts.Kind.ScheduledNotSent,
            "Deleted task prompt was taken" to HubToasts.Kind.DeletedTaskPromptTaken,
            "Paused task prompt was taken" to HubToasts.Kind.PausedTaskPromptTaken,
        )
        scheduled.forEach { (title, kind) ->
            assertEquals(kind, policy.accept(toast(title = title, sessionId = "s1"), "s1", 13_000)?.kind)
        }
    }

    @Test
    fun `same-copy questions remain distinct when their real target IDs differ`() {
        val policy = HubToasts.Policy()
        val first = toast(title = "Permission Request", body = "Bash: status", sessionId = "s1", requestId = "p1")
        val original = assertNotNull(policy.accept(first, "s1", 0))
        assertNull(policy.accept(first.copy(data = first.data.copy(body = "Updated copy")), "s1", 2_499))
        assertEquals(original.key, policy.accept(first, "s1", 2_500)?.key)
        assertNotEquals(original.key, policy.accept(first.copy(data = first.data.copy(requestId = "p2")), "s1", 2_501)?.key)
        val unknown = first.copy(data = first.data.copy(requestId = null))
        val inferred = assertNotNull(policy.accept(unknown, "s1", 2_502, resolveRequest = { "p3" }))
        assertEquals("p3", inferred.destination?.exactRequestId)
        assertNotEquals(original.key, inferred.key)
    }
}
