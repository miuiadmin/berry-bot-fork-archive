package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.hapiTokens

/** Dry-run preview awaiting user confirmation before permanent context deletion. */
internal data class PendingDeleteMessage(
    val messageId: String,
    val deletedCount: Int,
    val expandedReason: String?,
    val expectedEpoch: Long?,
    val pending: Boolean = false,
)

@Composable
internal fun DeleteMessageConfirmDialog(
    state: PendingDeleteMessage,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val bodyText = when (state.expandedReason) {
        "turn_root", "role_alternation" ->
            stringResource(R.string.chat_delete_confirm_turn, state.deletedCount.coerceAtLeast(1))
        "tool_pair" ->
            stringResource(R.string.chat_delete_confirm_tool_pair, state.deletedCount.coerceAtLeast(1))
        else -> stringResource(R.string.chat_delete_confirm_single)
    }
    HapiAlertDialog(
        onDismissRequest = { if (!state.pending) onDismiss() },
        modifier = Modifier.testTag("chat-delete-confirm-dialog"),
        title = { Text(stringResource(R.string.chat_delete_confirm_title)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = bodyText,
                    style = MaterialTheme.typography.bodyMedium,
                    color = tokens.fg,
                )
            }
        },
        confirmButton = {
            HapiButton(
                label = stringResource(if (state.pending) R.string.chat_delete_pending else R.string.chat_delete_confirm_button),
                onClick = onConfirm,
                enabled = !state.pending,
                variant = HapiButtonVariant.Destructive,
                modifier = Modifier.testTag("chat-delete-confirm-button"),
            )
        },
        dismissButton = {
            HapiDialogDismissButton(
                label = stringResource(R.string.chat_cancel),
                onClick = onDismiss,
                enabled = !state.pending,
            )
        },
    )
}
