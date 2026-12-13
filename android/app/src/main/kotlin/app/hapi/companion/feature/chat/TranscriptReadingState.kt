package app.hapi.companion.feature.chat

import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable

@Stable
internal class TranscriptReadingState(
    followsTail: Boolean = true,
    savedAnchorKey: String? = null,
    savedAnchorOffsetPx: Int = 0,
    consumedJumpGeneration: Long = 0L,
) {
    var followsTail by mutableStateOf(followsTail)
    var savedAnchorKey: String? by mutableStateOf(savedAnchorKey)
    var savedAnchorOffsetPx: Int by mutableIntStateOf(savedAnchorOffsetPx)
    var consumedJumpGeneration: Long by mutableLongStateOf(consumedJumpGeneration)
}

@Composable
internal fun rememberTranscriptReadingState(sessionId: String): TranscriptReadingState = rememberSaveable(
    sessionId,
    saver = listSaver<TranscriptReadingState, Any?>(
        save = { listOf(it.followsTail, it.savedAnchorKey, it.savedAnchorOffsetPx, it.consumedJumpGeneration) },
        restore = { saved ->
            TranscriptReadingState(
                followsTail = (saved.getOrNull(0) as? Boolean) ?: true,
                savedAnchorKey = saved.getOrNull(1) as? String,
                savedAnchorOffsetPx = (saved.getOrNull(2) as? Number)?.toInt() ?: 0,
                consumedJumpGeneration = (saved.getOrNull(3) as? Number)?.toLong() ?: 0L,
            )
        },
    ),
) { TranscriptReadingState() }
