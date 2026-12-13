package app.hapi.companion.feature.toasts

import app.hapi.data.sse.EngineEvent
import app.hapi.protocol.wire.SyncEvent
import app.hapi.protocol.wire.SyncEvents
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class HubNoticeSourceTest {
    @Test
    fun `real agent rows yield readable notices but live snapshots and non replies do not`() = runTest {
        val source = HubNoticeSource()
        val output = mutableListOf<HubNoticeEvent>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { source.events.collect { output += it } }
        source.onHandshake(EngineEvent.Resume.Gap)
        source.onMessage(codex("live-stream:x", data = """{"type":"message","id":"x","live":true,"message":"Par"}"""))
        source.onMessage(codex("reasoning", data = """{"type":"reasoning","message":"Private reasoning"}"""))
        source.onMessage(frame("user", """{"role":"user","content":"Hi"}"""))
        source.onMessage(frame("system", """{"role":"system","content":"Update"}"""))
        source.onMessage(frame("wrapped-user", """{"role":"agent","content":{"type":"output","data":{"type":"user","message":{"content":[{"type":"text","text":"Hello"},{"type":"tool_result","tool_use_id":"x","content":"result"}]}}}}"""))
        source.onMessage(frame("garbage", """{"role":"agent","content":{"garbage":"JSON debug fallback"}}"""))
        source.onMessage(frame("sidechain", """{"role":"agent","content":{"type":"output","data":{"type":"assistant","isSidechain":true,"message":{"content":"Hidden child"}}}}"""))
        source.onMessage(codex("reply", data = """{"type":"message","id":"x","streamSnapshot":true,"message":"## Final\n**Done** with [tests](https://example.com).\n\nAGENT_NOTIFY_SUMMARY {\"summary\":\"ok\"}"}"""))
        source.onMessage(codex("reply", data = """{"type":"message","message":"Duplicate row"}"""))
        source.onMessage(codex("another-row", data = """{"type":"message","id":"x","message":"Duplicate stream"}"""))
        source.onMessage(frame("claude", """{"role":"agent","content":{"type":"output","data":{"type":"assistant","message":{"content":[{"type":"text","text":"Claude reply"},{"type":"thinking","thinking":"Internal"}]}}}}"""))
        assertEquals(listOf<HubNoticeEvent>(HubNoticeEvent.Reply("s1", "Final Done with tests."), HubNoticeEvent.Reply("s1", "Claude reply")), output)
    }

    @Test
    fun `reconnect replay and hidden frames are dropped without discarding an ephemeral Hub toast`() = runTest {
        val source = HubNoticeSource()
        val output = mutableListOf<HubNoticeEvent>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { source.events.collect { output += it } }
        source.onMessage(codex("before-handshake"))
        source.onHandshake(EngineEvent.Resume.Ok)
        source.onMessage(codex("replay", at = 50))
        val ready = SyncEvent.Toast(data = SyncEvent.Toast.Data("Ready for input", "Codex is waiting in Alpha", "s1", "/sessions/s1"))
        source.onToast(ready)
        source.onHeartbeat(100)
        source.onMessage(codex("interleaved-replay", at = 100))
        source.onMessage(codex("live", at = 101))
        source.setForeground(false, 101)
        source.onMessage(codex("hidden", at = 105))
        source.onToast(ready)
        source.setForeground(true, 120)
        source.onMessage(codex("background-buffer", at = 119))
        source.onMessage(codex("live-after-return", at = 121))
        assertEquals(listOf(HubNoticeEvent.Toast(ready), HubNoticeEvent.Reply("s1", "Settled"), HubNoticeEvent.Reply("s1", "Settled")), output)
    }

    private fun codex(id: String, at: Long = 1, data: String = """{"type":"message","message":"Settled"}""") =
        frame(id, """{"role":"agent","content":{"type":"codex","data":$data}}""", at)

    private fun frame(id: String, content: String, at: Long = 1): SyncEvent.MessageReceived = checkNotNull(
        SyncEvents.parse("""{"type":"message-received","sessionId":"s1","message":{"id":"$id","seq":1,"createdAt":$at,"content":$content}}""")
            as? SyncEvent.MessageReceived,
    )
}
