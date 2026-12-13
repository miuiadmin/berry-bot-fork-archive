package app.hapi.companion.feature.chat

import app.hapi.protocol.window.MessageWindowState

/**
 * Bounded hub-scoped LRU of the last rendered [ChatUiState] per session.
 *
 * Re-entering a cached session seeds [ChatViewModel.uiState] synchronously on
 * Frame 0 (zero skeleton flash, zero hollow status-ring flash, zero +100ms
 * SessionStatusPanel / historyGate pop-in) whenever the in-memory
 * [MessageWindowStore] still holds the exact same window version and epoch.
 */
internal class ChatUiSnapshotCache(private val maxEntries: Int = 12) {
    private data class Entry(
        val state: ChatUiState,
        val messagesVersion: Long,
        val historyVersion: Long,
        val epoch: Long?,
    )

    private val entries = LinkedHashMap<String, Entry>(16, 0.75f, true)

    @Synchronized
    fun get(sessionId: String, window: MessageWindowState): ChatUiState? {
        val entry = entries[sessionId] ?: return null
        if (entry.messagesVersion != window.messagesVersion ||
            entry.historyVersion != window.historyVersion ||
            entry.epoch != window.epoch
        ) {
            return null
        }
        return entry.state
    }

    @Synchronized
    fun put(sessionId: String, state: ChatUiState, window: MessageWindowState) {
        if (state.isInitialLoading || state.loadFailed || state.loadRetrying || state.blocks.isEmpty()) return
        entries[sessionId] = Entry(
            state = state,
            messagesVersion = window.messagesVersion,
            historyVersion = window.historyVersion,
            epoch = window.epoch,
        )
        while (entries.size > maxEntries) {
            val oldest = entries.keys.firstOrNull() ?: break
            entries.remove(oldest)
        }
    }

    @Synchronized
    fun remove(sessionId: String) {
        entries.remove(sessionId)
    }

    @Synchronized
    fun clear() {
        entries.clear()
    }
}
