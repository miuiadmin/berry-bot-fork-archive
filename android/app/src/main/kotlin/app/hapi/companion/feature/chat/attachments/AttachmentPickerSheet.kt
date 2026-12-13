package app.hapi.companion.feature.chat.attachments

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiCameraGlyph
import app.hapi.companion.ui.components.HapiClipboardGlyph
import app.hapi.companion.ui.components.HapiDocGlyph
import app.hapi.companion.ui.components.HapiImageGlyph
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.companion.ui.components.HapiChoiceDialog


/**
 * The composer "+" picker (B-M3f): attachment sources. The launchers (photo
 * picker / TakePicture / OpenDocument) live in the screen — this is pure
 * chrome. A fourth "paste from clipboard" row (paste-to-attach) renders only
 * when the caller passes both [clipboardLabel] and [onPasteFromClipboard].
 *
 * P7c: a centred dialog (was a bottom sheet). Four rows are a choice, not a
 * form, and a sheet pinned to the bottom edge put them under the navigation
 * bar with nothing above them.
 */
@Composable
fun AttachmentPickerSheet(
    onDismiss: () -> Unit,
    onPickPhotos: () -> Unit,
    onTakePhoto: () -> Unit,
    onPickFiles: () -> Unit,
    /** Clip label/mime for the clipboard row; non-null (with the callback) shows it. */
    clipboardLabel: String? = null,
    onPasteFromClipboard: (() -> Unit)? = null,
) {
    HapiChoiceDialog(onDismissRequest = onDismiss, tag = "attachment-picker-dialog") {
        Text(
            text = stringResource(R.string.chat_picker_title),
            style = MaterialTheme.typography.titleSmall,
            color = MaterialTheme.hapi.hint,
            modifier = Modifier.padding(horizontal = 20.dp, vertical = 6.dp),
        )
        PickerRow(icon = HapiImageGlyph, label = stringResource(R.string.chat_picker_photos), onClick = { onDismiss(); onPickPhotos() })
        PickerRow(icon = HapiCameraGlyph, label = stringResource(R.string.chat_picker_camera), onClick = { onDismiss(); onTakePhoto() })
        PickerRow(icon = HapiDocGlyph, label = stringResource(R.string.chat_picker_files), onClick = { onDismiss(); onPickFiles() })
        if (clipboardLabel != null && onPasteFromClipboard != null) {
            PickerRow(
                icon = HapiClipboardGlyph,
                label = stringResource(R.string.chat_picker_clipboard),
                detail = clipboardLabel,
                onClick = { onDismiss(); onPasteFromClipboard() },
            )
        }
    }
}

@Composable
private fun PickerRow(icon: ImageVector, label: String, onClick: () -> Unit, detail: String? = null) {
    val tokens = MaterialTheme.hapiTokens
    val chipFill = app.hapi.companion.ui.theme.BerrySurfaceSpec.iconChipFill(tokens)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 10.dp),
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .size(32.dp)
                .background(chipFill, RoundedCornerShape(10.dp)),
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = tokens.fg.copy(alpha = 0.85f),
                modifier = Modifier.size(18.dp),
            )
        }
        Spacer(modifier = Modifier.width(12.dp))
        Column(modifier = Modifier.weight(1f)) {
            Text(text = label, style = MaterialTheme.typography.bodyLarge)
            // Secondary line for the clipboard row (clip label / mime).
            detail?.let {
                Text(
                    text = it,
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.hapi.hint,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Preview(showBackground = true)
@Composable
private fun AttachmentPickerRowsPreview() {
    HapiTheme {
        Surface {
            Column {
                PickerRow(icon = HapiImageGlyph, label = "Photo library", onClick = {})
                PickerRow(icon = HapiCameraGlyph, label = "Camera", onClick = {})
                PickerRow(icon = HapiDocGlyph, label = "Files", onClick = {})
                PickerRow(icon = HapiClipboardGlyph, label = "Paste from clipboard", detail = "image/png", onClick = {})
            }
        }
    }
}
