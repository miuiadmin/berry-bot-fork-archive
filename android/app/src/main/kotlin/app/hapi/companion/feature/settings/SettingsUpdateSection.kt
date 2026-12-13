package app.hapi.companion.feature.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.BerryDesign
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.data.update.UpdateFailure

/**
 * Berry Design "Check for update" card inside the About page.
 * Preserves all seven [UpdatePhase] faces and every `settings-update-*` tag.
 */
@Composable
internal fun SettingsUpdateSection(panel: UpdatePanel) {
    val state = panel.state
    val tokens = MaterialTheme.hapiTokens
    SettingsSection(title = stringResource(R.string.settings_about_update_title)) {
        BerryAboutRow(
            icon = HapiIcons.ToolSparkles,
            label = stringResource(R.string.settings_about_update_current),
            value = panel.currentVersion,
            modifier = Modifier.testTag("settings-update-current"),
        )
        BerryAboutInsetDivider()
        when (state.phase) {
            UpdatePhase.IDLE -> UpdateButtons(topPad = 14.dp) {
                BerryAboutActionButton(
                    label = stringResource(R.string.settings_about_update_check),
                    onClick = panel.onCheck,
                    primary = true,
                    modifier = Modifier.fillMaxWidth().testTag("settings-update-check"),
                )
            }

            UpdatePhase.CHECKING -> UpdateLine(
                text = stringResource(R.string.settings_about_update_checking),
                tag = "settings-update-checking",
                dim = true,
            )

            UpdatePhase.UP_TO_DATE -> {
                UpdatePillLine(
                    text = stringResource(R.string.settings_about_update_latest),
                    tag = "settings-update-status",
                    containerColor = tokens.badgeSuccessText.copy(alpha = if (tokens.isDark) 0.16f else 0.10f),
                    contentColor = tokens.badgeSuccessText,
                )
                UpdateButtons {
                    BerryAboutActionButton(
                        label = stringResource(R.string.settings_about_update_check_again),
                        onClick = panel.onCheck,
                        primary = false,
                        modifier = Modifier.fillMaxWidth().testTag("settings-update-check"),
                    )
                }
            }

            UpdatePhase.AVAILABLE -> {
                val update = state.update
                if (update == null) {
                    UpdateLine(
                        text = stringResource(R.string.settings_about_update_error_malformed),
                        tag = "settings-update-error",
                        error = true,
                    )
                } else {
                    BerryAboutRow(
                        icon = HapiIcons.Info,
                        label = stringResource(R.string.settings_about_update_available, update.versionName),
                        value = update.apk.sizeBytes.takeIf { it > 0 }?.let(UsageMath::formatBytes),
                        valueColor = tokens.link,
                        modifier = Modifier.testTag("settings-update-available"),
                    )
                    val notes = updateNotesPreview(update.notes)
                    if (notes.isNotEmpty()) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(start = 18.dp, end = 18.dp, bottom = 12.dp)
                                .clip(BerryDesign.ControlShape)
                                .background(BerryDesign.groupedCanvas(tokens))
                                .border(0.5.dp, BerryDesign.whisperRim(tokens), BerryDesign.ControlShape)
                                .padding(horizontal = 14.dp, vertical = 10.dp),
                        ) {
                            Text(
                                text = notes,
                                style = MaterialTheme.typography.bodySmall.copy(lineHeight = 18.sp),
                                color = MaterialTheme.hapi.hint,
                                maxLines = NOTES_MAX_LINES,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.testTag("settings-update-notes"),
                            )
                        }
                    }
                    UpdateButtons {
                        BerryAboutActionButton(
                            label = stringResource(R.string.settings_about_update_download),
                            onClick = panel.onDownload,
                            primary = true,
                            modifier = Modifier.fillMaxWidth().testTag("settings-update-download"),
                        )
                    }
                }
            }

            UpdatePhase.DOWNLOADING -> {
                val progress = state.progress
                UpdateLine(
                    text = if (progress.known) {
                        stringResource(R.string.settings_about_update_downloading, progress.percent)
                    } else {
                        stringResource(R.string.settings_about_update_downloading_size, UsageMath.formatBytes(progress.bytesRead))
                    },
                    tag = "settings-update-progress",
                )
                Column(Modifier.fillMaxWidth().padding(start = 18.dp, end = 18.dp, bottom = 16.dp)) {
                    SettingsMeter(
                        fraction = progress.fraction,
                        height = 8.dp,
                        modifier = Modifier.testTag("settings-update-meter"),
                    )
                }
            }

            UpdatePhase.READY -> {
                val ready = state.update
                if (ready == null) {
                    UpdateLine(
                        text = stringResource(R.string.settings_about_update_error_malformed),
                        tag = "settings-update-error",
                        error = true,
                    )
                } else {
                    UpdatePillLine(
                        text = stringResource(R.string.settings_about_update_ready, ready.versionName),
                        tag = "settings-update-ready",
                        containerColor = tokens.link.copy(alpha = if (tokens.isDark) 0.16f else 0.10f),
                        contentColor = tokens.link,
                    )
                    InstallTroubleLine(state.installTrouble, panel)
                    UpdateButtons {
                        BerryAboutActionButton(
                            label = stringResource(R.string.settings_about_update_install),
                            onClick = panel.onInstall,
                            primary = true,
                            modifier = Modifier.fillMaxWidth().testTag("settings-update-install"),
                        )
                    }
                }
            }

            UpdatePhase.FAILED -> {
                UpdateLine(
                    text = state.failure?.let { updateFailureText(it) }
                        ?: stringResource(R.string.settings_about_update_error_malformed),
                    tag = "settings-update-error",
                    error = true,
                )
                UpdateButtons {
                    BerryAboutActionButton(
                        label = stringResource(R.string.settings_about_update_retry),
                        onClick = panel.onRetry,
                        primary = true,
                        modifier = Modifier.fillMaxWidth().testTag("settings-update-retry"),
                    )
                }
            }
        }
    }
}

@Composable
private fun InstallTroubleLine(trouble: InstallTrouble?, panel: UpdatePanel) {
    when (trouble) {
        InstallTrouble.UNKNOWN_SOURCES -> InstallNotice(
            text = stringResource(R.string.settings_about_update_unknown_sources),
            onOpenSettings = panel.onOpenInstallSettings,
        )

        InstallTrouble.NO_INSTALLER -> UpdateLine(
            text = stringResource(R.string.settings_about_update_no_installer),
            tag = "settings-update-notice",
            error = true,
        )

        null -> Unit
    }
}

@Composable
private fun UpdatePillLine(
    text: String,
    tag: String,
    containerColor: androidx.compose.ui.graphics.Color,
    contentColor: androidx.compose.ui.graphics.Color,
) {
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 18.dp, end = 18.dp, top = 14.dp, bottom = 12.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .background(containerColor)
                .padding(horizontal = 14.dp, vertical = 10.dp)
                .testTag(tag),
        ) {
            Text(
                text = text,
                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                color = contentColor,
            )
        }
    }
}

@Composable
private fun UpdateLine(text: String, tag: String, error: Boolean = false, dim: Boolean = false) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodyMedium,
        color = when {
            error -> MaterialTheme.colorScheme.error
            dim -> MaterialTheme.hapi.hint
            else -> MaterialTheme.hapiTokens.fg
        },
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 18.dp, vertical = 14.dp)
            .testTag(tag),
    )
}

@Composable
private fun UpdateButtons(
    topPad: androidx.compose.ui.unit.Dp = 0.dp,
    content: @Composable RowScope.() -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 18.dp, end = 18.dp, top = topPad, bottom = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        content = content,
    )
}

@Composable
private fun InstallNotice(text: String, onOpenSettings: () -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 18.dp)
            .padding(bottom = 12.dp)
            .clip(BerryDesign.ControlShape)
            .clickable(role = Role.Button, onClick = onOpenSettings)
            .padding(horizontal = 10.dp, vertical = 8.dp)
            .testTag("settings-update-notice"),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.error,
        )
    }
}

@Composable
internal fun updateFailureText(failure: UpdateFailure): String = when (failure) {
    UpdateFailure.Offline -> stringResource(R.string.settings_about_update_error_offline)
    UpdateFailure.RateLimited -> stringResource(R.string.settings_about_update_error_rate_limited)
    UpdateFailure.NoRelease -> stringResource(R.string.settings_about_update_error_no_release)
    UpdateFailure.NoApkAsset -> stringResource(R.string.settings_about_update_error_no_asset)
    UpdateFailure.MalformedRelease -> stringResource(R.string.settings_about_update_error_malformed)
    UpdateFailure.ChecksumMissing -> stringResource(R.string.settings_about_update_error_checksum_missing)
    UpdateFailure.Storage -> stringResource(R.string.settings_about_update_error_storage)
    is UpdateFailure.Http -> stringResource(R.string.settings_about_update_error_http, failure.status)
    is UpdateFailure.ChecksumMismatch -> stringResource(R.string.settings_about_update_error_checksum_mismatch)
}

private const val NOTES_MAX_LINES = 24
