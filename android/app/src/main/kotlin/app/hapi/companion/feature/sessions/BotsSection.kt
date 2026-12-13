package app.hapi.companion.feature.sessions

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.HapiDialogError
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.components.rememberReducedMotion
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTokenSet
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.data.store.BotListState
import app.hapi.protocol.wire.BotDisplayStatus
import app.hapi.protocol.wire.BotStatusKey
import app.hapi.protocol.wire.BotStatusTone
import app.hapi.protocol.wire.BotSummary
import app.hapi.protocol.wire.botDisplayStatus
import app.hapi.protocol.wire.listableBots
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.launch

/** Unified semantic status color shared with BotLedgerBar and BotLedgerSheet. */
internal fun botStatusColor(status: BotDisplayStatus?, tokens: HapiTokenSet): Color = when (status?.key) {
    BotStatusKey.RUNNING -> tokens.badgeSuccessText
    BotStatusKey.PAUSED -> tokens.hint
    BotStatusKey.MACHINE_OFFLINE -> tokens.badgeWarningText
    BotStatusKey.FAILED -> if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600
    BotStatusKey.CREATING -> if (tokens.isDark) HapiPalette.blue300 else HapiPalette.blue500
    null -> tokens.hint
}

/** Shared centered archive confirmation dialog used by both BotsSection and BotLedgerSheet. */
@Composable
internal fun BotArchiveConfirmDialog(
    botName: String,
    busy: Boolean,
    error: String?,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
    confirmTag: String? = null,
) {
    HapiAlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        modifier = modifier,
        title = { Text(stringResource(R.string.bots_row_archive_title, botName)) },
        text = { Text(stringResource(R.string.bots_ledger_archive_desc)) },
        content = error?.let { msg ->
            {
                HapiDialogError(text = msg)
            }
        },
        confirmButton = {
            HapiDialogConfirmButton(
                label = stringResource(if (busy) R.string.berry_bot_archiving else R.string.bots_ledger_archive_confirm),
                variant = HapiButtonVariant.Destructive,
                enabled = !busy,
                modifier = if (confirmTag != null) Modifier.testTag(confirmTag) else Modifier,
                onClick = onConfirm,
            )
        },
        dismissButton = {
            HapiDialogDismissButton(
                label = stringResource(R.string.home_cancel),
                enabled = !busy,
                onClick = onDismiss,
            )
        },
    )
}

/** True when [BotsSection] will render visible content (error row or at least one listable bot). */
internal fun hasVisibleBotsSection(state: BotListState): Boolean = when (state) {
    BotListState.Loading, BotListState.Unsupported -> false
    is BotListState.Failed -> true
    is BotListState.Loaded -> listableBots(state.bots).isNotEmpty()
}

/**
 * The session list's "Bots" section (`web/src/components/Bots/BotsSection.tsx`).
 */
@Composable
fun BotsSection(
    state: BotListState,
    onOpenSession: (String) -> Unit,
    onArchiveBot: suspend (String) -> Unit,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
    collapsed: Boolean = false,
    onToggleCollapsed: (() -> Unit)? = null,
    compactRows: Boolean = false,
) {
    val tokens = MaterialTheme.hapiTokens
    val scope = rememberCoroutineScope()
    var localCollapsed by rememberSaveable { mutableStateOf(collapsed) }
    val effectiveCollapsed = if (onToggleCollapsed != null) collapsed else localCollapsed
    val handleToggle: () -> Unit = {
        if (onToggleCollapsed != null) {
            onToggleCollapsed()
        } else {
            localCollapsed = !localCollapsed
        }
    }
    var archiveBusy by remember { mutableStateOf(false) }
    var archiveError by remember { mutableStateOf<String?>(null) }
    var archiveConfirmTarget by remember { mutableStateOf<BotSummary?>(null) }
    var dialogError by remember { mutableStateOf<String?>(null) }

    val archiveFailedFallback = stringResource(R.string.bots_ledger_archive_failed)

    when (state) {
        BotListState.Loading, BotListState.Unsupported -> return
        is BotListState.Failed -> {
            Row(
                modifier = modifier
                    .fillMaxWidth()
                    .padding(horizontal = 8.dp, vertical = 6.dp)
                    .testTag("bots-section-error"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = stringResource(R.string.bots_section_load_failed),
                    fontSize = 12.sp,
                    color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    text = stringResource(R.string.bots_ledger_retry),
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    color = tokens.link,
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable(onClick = onRetry)
                        .padding(horizontal = 8.dp, vertical = 4.dp)
                        .testTag("bots-section-retry"),
                )
            }
            return
        }
        is BotListState.Loaded -> {
            val listed = remember(state.bots) { listableBots(state.bots) }
            if (listed.isEmpty()) return

            val collapseState = stringResource(
                if (effectiveCollapsed) R.string.sessions_group_expand else R.string.sessions_group_collapse,
            )

            Column(modifier = modifier.fillMaxWidth().testTag("bots-section")) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(onClick = handleToggle)
                        .semantics {
                            role = Role.Button
                            stateDescription = collapseState
                        }
                        .testTag("section-header-bots")
                        .heightIn(min = 32.dp)
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Chevron(effectiveCollapsed)
                    Text(
                        text = stringResource(R.string.bots_section_title),
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Medium,
                        color = tokens.fg,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    CountLabel(listed.size)
                }
                if (!effectiveCollapsed) {
                    listed.forEachIndexed { index, bot ->
                        Box(
                            modifier = Modifier.padding(
                                start = 16.dp,
                                top = if (index == 0) 4.dp else 2.dp,
                                bottom = if (index == listed.lastIndex) 4.dp else 0.dp,
                            ),
                        ) {
                            BotRow(
                                bot = bot,
                                compact = compactRows,
                                archiveBusy = archiveBusy,
                                onOpenSession = onOpenSession,
                                onArchiveImmediate = { botId ->
                                    if (archiveBusy) return@BotRow
                                    archiveBusy = true
                                    archiveError = null
                                    scope.launch {
                                        try {
                                            onArchiveBot(botId)
                                        } catch (c: CancellationException) {
                                            throw c
                                        } catch (e: Exception) {
                                            archiveError = formatBotError(e) ?: archiveFailedFallback
                                        } finally {
                                            archiveBusy = false
                                        }
                                    }
                                },
                                onArchiveRequest = { target ->
                                    dialogError = null
                                    archiveConfirmTarget = target
                                },
                            )
                        }
                    }
                    archiveError?.let { errorMsg ->
                        Text(
                            text = errorMsg,
                            fontSize = 12.sp,
                            color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                            modifier = Modifier
                                .padding(start = 24.dp, end = 8.dp, top = 4.dp, bottom = 4.dp)
                                .testTag("bots-section-action-error"),
                        )
                    }
                }
            }
        }
    }

    archiveConfirmTarget?.let { target ->
        BotArchiveConfirmDialog(
            botName = target.name,
            busy = archiveBusy,
            error = dialogError,
            confirmTag = "bots-section-archive-confirm",
            onDismiss = { archiveConfirmTarget = null },
            onConfirm = {
                if (archiveBusy) return@BotArchiveConfirmDialog
                archiveBusy = true
                dialogError = null
                scope.launch {
                    try {
                        onArchiveBot(target.id)
                        archiveConfirmTarget = null
                    } catch (c: CancellationException) {
                        throw c
                    } catch (e: Exception) {
                        dialogError = formatBotError(e) ?: archiveFailedFallback
                    } finally {
                        archiveBusy = false
                    }
                }
            },
        )
    }
}

@Composable
private fun BotRow(
    bot: BotSummary,
    compact: Boolean,
    archiveBusy: Boolean,
    onOpenSession: (String) -> Unit,
    onArchiveImmediate: (String) -> Unit,
    onArchiveRequest: (BotSummary) -> Unit,
) {
    val display = botDisplayStatus(bot) ?: return
    val tokens = MaterialTheme.hapiTokens
    val iconSize = if (compact) 16.dp else 24.dp
    val statusColor = when (display.tone) {
        BotStatusTone.NORMAL -> MaterialTheme.hapi.hint
        BotStatusTone.WARNING -> tokens.badgeWarningText
        BotStatusTone.DANGER -> if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600
    }
    val statusText = stringResource(botStatusLabelRes(display))
    val needs = bot.counts.needsYou
    val homeSessionId = bot.homeChatSessionId

    var armedFailedArchive by remember(bot.id) { mutableStateOf(false) }

    val interactionSource = remember { MutableInteractionSource() }
    val isPressed by interactionSource.collectIsPressedAsState()
    val reducedMotion = rememberReducedMotion()
    val rowBackground by animateColorAsState(
        targetValue = if (homeSessionId != null && isPressed) {
            sessionRowPressedBackground(tokens)
        } else {
            Color.Transparent
        },
        animationSpec = when {
            reducedMotion -> snap()
            isPressed -> tween(durationMillis = SESSION_ROW_PRESS_IN_MILLIS, easing = FastOutSlowInEasing)
            else -> tween(durationMillis = SESSION_ROW_HIGHLIGHT_FADE_OUT_MILLIS, easing = FastOutSlowInEasing)
        },
        label = "bot-row-bg",
    )

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(app.hapi.companion.ui.theme.BerryDesign.ControlShape)
            .background(rowBackground)
            .then(
                if (homeSessionId != null) {
                    Modifier.clickable(
                        interactionSource = interactionSource,
                        indication = null,
                        onClick = { onOpenSession(homeSessionId) },
                    )
                } else {
                    Modifier.alpha(0.7f)
                },
            )
            .padding(
                start = 10.dp,
                end = 4.dp,
                top = if (compact) 6.dp else 8.dp,
                bottom = if (compact) 6.dp else 8.dp,
            )
            .testTag("bot-row-${bot.id}"),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            modifier = Modifier
                .size(iconSize)
                .testTag("bot-row-icon-${bot.id}"),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = HapiIcons.Bot,
                contentDescription = null,
                tint = tokens.fg,
                modifier = Modifier.size(iconSize),
            )
        }
        Spacer(modifier = Modifier.width(if (compact) 8.dp else 10.dp))
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = bot.name,
                fontSize = 14.sp,
                color = tokens.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            // Web keeps the failure reason on the row's `title`; a phone has no hover, so it is a line of its own.
            if (bot.state == "failed") {
                bot.lastError?.takeIf { it.isNotBlank() }?.let { reason ->
                    Text(
                        text = reason,
                        fontSize = 11.sp,
                        color = MaterialTheme.hapi.hint,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.testTag("bot-row-error-${bot.id}"),
                    )
                }
            }
        }
        Spacer(modifier = Modifier.width(8.dp))
        Text(
            text = statusText,
            fontSize = 11.sp,
            color = statusColor,
            maxLines = 1,
        )
        if (needs > 0) {
            Spacer(modifier = Modifier.width(8.dp))
            val badgeDesc = stringResource(R.string.bots_needs_you_badge, needs)
            app.hapi.companion.ui.theme.BerryCountBadge(
                count = needs,
                contentDescription = badgeDesc,
                modifier = Modifier.testTag("bot-needs-you-badge"),
            )
        }
        if (homeSessionId == null && bot.state == "failed") {
            Spacer(modifier = Modifier.width(8.dp))
            val label = stringResource(
                if (armedFailedArchive) R.string.bots_row_confirm_archive else R.string.bots_row_archive,
            )
            Box(
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .then(if (armedFailedArchive) Modifier.background(HapiPalette.red600) else Modifier)
                    .clickable(enabled = !archiveBusy) {
                        if (armedFailedArchive) {
                            armedFailedArchive = false
                            onArchiveImmediate(bot.id)
                        } else {
                            armedFailedArchive = true
                        }
                    }
                    .padding(horizontal = 8.dp, vertical = 2.dp)
                    .testTag("bot-row-archive-${bot.id}"),
            ) {
                Text(
                    text = label,
                    fontSize = 11.sp,
                    color = if (armedFailedArchive) Color.White else MaterialTheme.hapi.hint,
                )
            }
        } else if (homeSessionId != null && bot.state != "creating") {
            Spacer(modifier = Modifier.width(8.dp))
            IconButton(
                onClick = { onArchiveRequest(bot) },
                enabled = !archiveBusy,
                modifier = Modifier.size(28.dp).testTag("bot-row-archive-action-${bot.id}"),
            ) {
                Icon(
                    imageVector = HapiIcons.Archive,
                    contentDescription = stringResource(R.string.bots_ledger_archive),
                    tint = MaterialTheme.hapi.hint,
                    modifier = Modifier.size(16.dp),
                )
            }
        }
    }
}

private fun botStatusLabelRes(status: BotDisplayStatus): Int = when (status.key) {
    BotStatusKey.CREATING -> R.string.bots_status_creating
    BotStatusKey.RUNNING -> R.string.bots_status_running
    BotStatusKey.PAUSED -> R.string.bots_status_paused
    BotStatusKey.FAILED -> R.string.bots_status_failed
    BotStatusKey.MACHINE_OFFLINE -> R.string.bots_status_machine_offline
}

private fun formatBotError(error: Throwable): String? =
    error.message?.takeIf { it.isNotBlank() }
