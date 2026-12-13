package app.hapi.companion.feature.chat

import androidx.annotation.StringRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.feature.chat.composer.StatusColors
import app.hapi.companion.feature.home.GlobalConnectionNotice
import app.hapi.companion.feature.home.connectionFailureReasonText
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.components.rememberPulseAlpha
import app.hapi.companion.ui.theme.BerrySurfaceSpec
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.data.sse.ConnectionFailure
import app.hapi.data.sse.OutageNotice

internal enum class ChatConnectionKind { OFFLINE, SERVER, SESSION, AUTH }

internal data class ChatConnectionNotice(val kind: ChatConnectionKind, val failure: ConnectionFailure? = null) {
    val isTransportOutage: Boolean get() = kind != ChatConnectionKind.AUTH
}

/** The device and Hub are broader than a single session; show the most useful cause once. */
internal fun chatConnectionNotice(
    global: GlobalConnectionNotice?,
    session: OutageNotice?,
    sessionKnownStopped: Boolean,
    hubOutage: OutageNotice? = null,
): ChatConnectionNotice? = when {
    global == GlobalConnectionNotice.Offline -> ChatConnectionNotice(ChatConnectionKind.OFFLINE)
    hubOutage != null -> ChatConnectionNotice(ChatConnectionKind.SERVER, hubOutage.failure)
    global is GlobalConnectionNotice.Reconnecting -> ChatConnectionNotice(ChatConnectionKind.SERVER, global.failure)
    global is GlobalConnectionNotice.AuthRefresh -> ChatConnectionNotice(ChatConnectionKind.AUTH, global.failure)
    session != null && !sessionKnownStopped -> ChatConnectionNotice(ChatConnectionKind.SESSION, session.failure)
    else -> null
}

internal enum class ChatTitleStatus(@StringRes val label: Int) {
    UNKNOWN(R.string.chat_chrome_status_checking),
    STOPPED(R.string.chat_chrome_status_stopped),
    OFFLINE(R.string.chat_chrome_network_offline),
    RECONNECTING(R.string.connection_reconnecting),
    RESTORING(R.string.chat_status_restoring),
    WAITING(R.string.chat_chrome_status_waiting),
    WORKING(R.string.chat_chrome_status_working),
    ONLINE(R.string.chat_status_online);

    val breathes: Boolean get() = this == WORKING
}

internal fun chatTitleStatus(
    header: ChatHeaderUi,
    offline: Boolean = false,
    recovering: Boolean = false,
    restoring: Boolean = false,
    known: Boolean = true,
): ChatTitleStatus = when {
    offline -> ChatTitleStatus.OFFLINE
    restoring -> ChatTitleStatus.RESTORING
    known && !header.active -> ChatTitleStatus.STOPPED
    recovering -> ChatTitleStatus.RECONNECTING
    !known -> ChatTitleStatus.UNKNOWN
    header.pendingRequestsCount > 0 -> ChatTitleStatus.WAITING
    header.thinking -> ChatTitleStatus.WORKING
    else -> ChatTitleStatus.ONLINE
}

/** A fixed slot: the halo changes paint, never the title's position or the transcript viewport. */
@Composable
internal fun ChatTitleStatusLight(status: ChatTitleStatus) {
    val tokens = MaterialTheme.hapiTokens
    val label = stringResource(status.label)
    val hollow = status == ChatTitleStatus.RECONNECTING || status == ChatTitleStatus.RESTORING ||
        status == ChatTitleStatus.UNKNOWN
    val color = when (status) {
        ChatTitleStatus.ONLINE -> StatusColors.Green
        ChatTitleStatus.WORKING -> StatusColors.Blue
        ChatTitleStatus.WAITING, ChatTitleStatus.RECONNECTING, ChatTitleStatus.RESTORING -> tokens.badgeWarningText
        else -> tokens.hint
    }
    val glow = if (status.breathes) rememberPulseAlpha("chat-title-breath", from = 0.25f, to = 0.90f, periodMillis = 950) else 0f
    Box(
        Modifier.size(14.dp)
            .testTag("chat-title-status")
            .semantics { contentDescription = label }
            .drawBehind {
                if (status.breathes) {
                    drawCircle(color.copy(alpha = 0.20f * glow), radius = (4f + 2f * glow).dp.toPx())
                }
                if (hollow) drawCircle(color, radius = 3.5.dp.toPx(), style = Stroke(1.3.dp.toPx()))
                else drawCircle(color.copy(alpha = if (status.breathes) 0.70f + 0.30f * glow else 1f), radius = 4.dp.toPx())
            },
    )
}

/** In-flow, neutral card; existing conversation chrome measures it to preserve the reader's anchor. */
@Composable
internal fun ChatConnectionCard(notice: ChatConnectionNotice, retrying: Boolean = false, onRetry: () -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    var expanded by remember(notice.kind) { mutableStateOf(false) }
    val offline = notice.kind == ChatConnectionKind.OFFLINE
    val title = stringResource(when (notice.kind) {
        ChatConnectionKind.OFFLINE -> R.string.chat_chrome_network_offline
        ChatConnectionKind.SERVER -> R.string.chat_chrome_server_unreachable
        ChatConnectionKind.SESSION -> R.string.chat_chrome_session_unreachable
        ChatConnectionKind.AUTH -> R.string.chat_chrome_signin_refresh_failed
    })
    val detail = notice.failure
    Surface(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp).testTag("chat-connection-card"),
        shape = RoundedCornerShape(16.dp),
        color = BerrySurfaceSpec.elevatedSurface(tokens),
        border = BorderStroke(0.5.dp, BerrySurfaceSpec.whisperRim(tokens)),
    ) {
        Column(Modifier.padding(horizontal = 12.dp, vertical = 4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(
                    if (offline) HapiIcons.ToolGlobe else HapiIcons.Sync,
                    contentDescription = null,
                    tint = if (offline) tokens.hint else tokens.badgeWarningText,
                    modifier = Modifier.size(18.dp),
                )
                Column(Modifier.weight(1f).padding(vertical = 6.dp).semantics(mergeDescendants = true) {
                    liveRegion = LiveRegionMode.Polite
                }) {
                    Text(title, style = MaterialTheme.typography.labelLarge, color = tokens.fg, fontWeight = FontWeight.SemiBold)
                    Text(
                        stringResource(if (offline) R.string.chat_chrome_network_offline_hint else R.string.chat_chrome_retrying_automatically),
                        style = MaterialTheme.typography.labelSmall,
                        color = tokens.hint,
                    )
                }
                if (detail != null) {
                    IconButton(onClick = { expanded = !expanded }, modifier = Modifier.sizeIn(minWidth = 48.dp, minHeight = 48.dp)) {
                        Icon(
                            HapiIcons.Info,
                            contentDescription = stringResource(if (expanded) R.string.chat_chrome_hide_details else R.string.chat_chrome_show_details),
                            tint = tokens.hint,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
                if (!offline) {
                    TextButton(onClick = onRetry, enabled = !retrying, modifier = Modifier.sizeIn(minWidth = 48.dp, minHeight = 48.dp)) {
                        Text(stringResource(if (retrying) R.string.chat_retrying else R.string.chat_retry))
                    }
                }
            }
            if (detail != null && expanded) {
                Text(connectionFailureReasonText(detail), style = MaterialTheme.typography.labelSmall, color = tokens.hint,
                    modifier = Modifier.padding(start = 26.dp, bottom = 6.dp))
            }
        }
    }
}
