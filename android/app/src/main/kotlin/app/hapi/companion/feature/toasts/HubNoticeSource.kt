package app.hapi.companion.feature.toasts

import app.hapi.data.sse.EngineEvent
import app.hapi.protocol.chat.assistantReplyPreview
import app.hapi.protocol.wire.SyncEvent
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.asSharedFlow

/** Canonical, non-replayed foreground events for a single Hub/account instance. */
internal sealed interface HubNoticeEvent {
    data class Toast(val event: SyncEvent.Toast) : HubNoticeEvent
    data class Reply(val sessionId: String, val preview: String) : HubNoticeEvent
}

internal class HubNoticeSource {
    private enum class Stream { BeforeHandshake, Fresh, Resumed }
    private data class ReplyIdentity(val sessionId: String, val id: String, val isStream: Boolean)

    private var stream = Stream.BeforeHandshake
    private var replayCutoff: Long? = null
    private var visibilityCutoff: Long? = null
    private var foreground = true
    private val seen = LinkedHashSet<ReplyIdentity>()
    private val mutableEvents = MutableSharedFlow<HubNoticeEvent>(extraBufferCapacity = 64)
    val events = mutableEvents.asSharedFlow()

    @Synchronized
    fun setForeground(visible: Boolean, hubNowMs: Long?) {
        if (foreground == visible) return
        foreground = visible
        // A kept-alive pipe can still have buffered messages across a background edge.
        if (visible) visibilityCutoff = hubNowMs
    }

    @Synchronized
    fun onHandshake(resume: EngineEvent.Resume) {
        stream = if (resume == EngineEvent.Resume.Ok) Stream.Resumed else Stream.Fresh
        replayCutoff = null
        // A gap is a new subscription with no replay (also handles a Hub clock reset).
        if (stream == Stream.Fresh) visibilityCutoff = null
    }

    @Synchronized
    fun onHeartbeat(timestamp: Long) {
        // Resume sends its replay after the handshake with no end marker. The hub stamps stored
        // message createdAt <= its write time; a new heartbeat gives us an authoritative lower
        // bound, even if the heartbeat happens to interleave the replay writes. Until this
        // sample arrives, continue to render the Hub's non-replayed Ready/permission toasts.
        if (stream == Stream.Resumed && replayCutoff == null && timestamp > 0) replayCutoff = timestamp
    }

    @Synchronized
    fun onMessage(event: SyncEvent.MessageReceived) {
        if (!foreground || stream == Stream.BeforeHandshake || event.sessionId.isBlank() || event.message.id.isBlank()) return
        if (stream == Stream.Resumed && replayCutoff == null) return
        if (event.message.createdAt <= maxOf(replayCutoff ?: 0, visibilityCutoff ?: 0)) return
        if (event.message.scheduledAt != null) return
        val reply = assistantReplyPreview(event.message) ?: return
        val row = ReplyIdentity(event.sessionId, event.message.id, isStream = false)
        val stream = reply.streamId?.let { ReplyIdentity(event.sessionId, it, isStream = true) }
        if (row in seen || (stream != null && stream in seen)) return
        seen.add(row)
        if (stream != null) seen.add(stream)
        while (seen.size > MaxSeen) seen.remove(seen.first())
        mutableEvents.tryEmit(HubNoticeEvent.Reply(event.sessionId, reply.text))
    }

    @Synchronized
    fun onToast(event: SyncEvent.Toast) {
        if (foreground) mutableEvents.tryEmit(HubNoticeEvent.Toast(event))
    }

    private companion object {
        const val MaxSeen = 512
    }
}
