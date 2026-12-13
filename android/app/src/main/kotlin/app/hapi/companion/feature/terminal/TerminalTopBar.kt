package app.hapi.companion.feature.terminal

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiChoiceDialog
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.HapiMenuHeading
import app.hapi.companion.ui.components.HapiMenuItem
import app.hapi.companion.ui.components.HapiMenuSeparator
import app.hapi.companion.ui.components.Text

/** Fixed high-contrast dark terminal surface & chrome palette (theme-independent). */
internal val TerminalCanvasBackground = Color(0xFF0D1117)
internal val TerminalChromeSurface = Color(0xFF161B22)
internal val TerminalChromeSurfaceElevated = Color(0xFF21262D)
internal val TerminalChromeBorder = Color(0xFF30363D)
internal val TerminalChromeOnSurface = Color(0xFFE6EDF3)
internal val TerminalChromeMuted = Color(0xFF8B949E)

/** Connection indicator colors (emerald / amber / red). */
internal val TerminalConnectedColor = Color(0xFF10B981)
internal val TerminalConnectingColor = Color(0xFFFBBF24)
internal val TerminalErrorColor = Color(0xFFEF4444)

/** The dot's tag: a reader's test, and the one node a state change is announced from. */
const val TERMINAL_STATUS_DOT_TAG: String = "terminal-status-dot"

/** One case-insensitive search hit inside a snapshot line's rendered text. */
internal data class TerminalSearchMatch(
    val lineIndex: Int,
    val startChar: Int,
    val endChar: Int,
)

/** Finds every non-overlapping case-insensitive occurrence of [query] across [lines]. */
internal fun findTerminalMatches(
    lines: List<TerminalSnapshotLine>,
    query: String,
): List<TerminalSearchMatch> {
    if (query.isEmpty()) return emptyList()
    val matches = ArrayList<TerminalSearchMatch>()
    lines.forEachIndexed { lineIndex, line ->
        val text = terminalLineText(line)
        if (text.length < query.length) return@forEachIndexed
        var from = 0
        while (from <= text.length - query.length) {
            val found = text.indexOf(query, startIndex = from, ignoreCase = true)
            if (found < 0) break
            matches.add(TerminalSearchMatch(lineIndex, found, found + query.length))
            from = found + query.length
        }
    }
    return matches
}

/**
 * Compact single-line terminal top bar:
 * Back + Session title/path + Connection status capsule + Search + Fullscreen + More.
 */
@Composable
internal fun TerminalTopBar(
    title: String?,
    subtitle: String,
    status: TerminalStatus,
    searchOpen: Boolean,
    onBack: () -> Unit,
    onToggleSearch: () -> Unit,
    onEnterImmersive: () -> Unit,
    onOpenMenu: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val view = LocalView.current
    Surface(
        color = TerminalChromeSurface,
        contentColor = TerminalChromeOnSurface,
        modifier = modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .windowInsetsPadding(
                    WindowInsets.statusBars.union(WindowInsets.displayCutout).only(WindowInsetsSides.Top),
                ),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(48.dp)
                    .padding(horizontal = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                IconButton(
                    onClick = onBack,
                    modifier = Modifier.size(40.dp).testTag("terminal-back"),
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Filled.ArrowBack,
                        contentDescription = stringResource(R.string.chat_back),
                        tint = TerminalChromeOnSurface,
                        modifier = Modifier.size(20.dp),
                    )
                }
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .padding(horizontal = 4.dp),
                    verticalArrangement = Arrangement.Center,
                ) {
                    val primary = title?.takeIf { it.isNotBlank() } ?: subtitle
                    Text(
                        text = primary,
                        style = MaterialTheme.typography.labelLarge.copy(
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                        ),
                        color = TerminalChromeOnSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (!title.isNullOrBlank() && title != subtitle) {
                        Text(
                            text = subtitle,
                            style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp),
                            color = TerminalChromeMuted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                ConnectionStatusCapsule(
                    status = status,
                    modifier = Modifier.padding(end = 2.dp),
                )
                IconButton(
                    onClick = {
                        performTerminalKeyHaptic(view)
                        onToggleSearch()
                    },
                    modifier = Modifier.size(36.dp).testTag("terminal-search-toggle"),
                ) {
                    Icon(
                        imageVector = HapiIcons.Search,
                        contentDescription = stringResource(R.string.berry_terminal_search),
                        tint = if (searchOpen) TerminalConnectingColor else TerminalChromeMuted,
                        modifier = Modifier.size(18.dp),
                    )
                }
                IconButton(
                    onClick = {
                        performTerminalKeyHaptic(view)
                        onEnterImmersive()
                    },
                    modifier = Modifier.size(36.dp).testTag("terminal-immersive-toggle"),
                ) {
                    Icon(
                        imageVector = HapiIcons.ComposerExpand,
                        contentDescription = stringResource(R.string.berry_terminal_enter_fullscreen),
                        tint = TerminalChromeMuted,
                        modifier = Modifier.size(18.dp),
                    )
                }
                IconButton(
                    onClick = {
                        performTerminalKeyHaptic(view)
                        onOpenMenu()
                    },
                    modifier = Modifier.size(36.dp).testTag("terminal-more-menu"),
                ) {
                    Icon(
                        imageVector = HapiIcons.MoreVertical,
                        contentDescription = stringResource(R.string.berry_terminal_more_actions),
                        tint = TerminalChromeOnSurface,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(1.dp)
                    .background(TerminalChromeBorder),
            )
        }
    }
}

@Composable
private fun ConnectionStatusCapsule(
    status: TerminalStatus,
    modifier: Modifier = Modifier,
) {
    val (accent, labelRes) = when (status) {
        TerminalStatus.Connected -> TerminalConnectedColor to R.string.terminal_status_connected
        TerminalStatus.Connecting -> TerminalConnectingColor to R.string.terminal_status_connecting
        is TerminalStatus.Reconnecting -> TerminalConnectingColor to R.string.berry_terminal_status_reconnecting
        TerminalStatus.Idle, is TerminalStatus.Error -> TerminalChromeMuted to R.string.terminal_status_offline
    }
    Surface(
        shape = CircleShape,
        color = accent.copy(alpha = 0.14f),
        border = BorderStroke(1.dp, accent.copy(alpha = 0.35f)),
        modifier = modifier,
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            StatusDot(status = status)
            Text(
                text = stringResource(labelRes),
                style = MaterialTheme.typography.labelSmall.copy(
                    fontSize = 10.sp,
                    fontWeight = FontWeight.Medium,
                ),
                color = if (status == TerminalStatus.Idle || status is TerminalStatus.Error) {
                    TerminalChromeMuted
                } else {
                    accent
                },
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                // Spoken once by StatusDot's polite live region so TalkBack never reads it twice.
                modifier = Modifier.clearAndSetSemantics {},
            )
        }
    }
}

/**
 * The connection dot in the top bar — a 10dp circle carrying a polite live region
 * and its current status label as content description (one node, one sentence).
 */
@Composable
internal fun StatusDot(status: TerminalStatus, modifier: Modifier = Modifier) {
    val (color, labelRes) = when (status) {
        TerminalStatus.Connected -> TerminalConnectedColor to R.string.terminal_status_connected
        TerminalStatus.Connecting -> TerminalConnectingColor to R.string.terminal_status_connecting
        is TerminalStatus.Reconnecting -> TerminalConnectingColor to R.string.berry_terminal_status_reconnecting
        TerminalStatus.Idle, is TerminalStatus.Error ->
            MaterialTheme.colorScheme.onSurfaceVariant to R.string.terminal_status_offline
    }
    val label = stringResource(labelRes)
    Box(
        modifier = modifier
            .size(10.dp)
            .background(color, CircleShape)
            .semantics {
                contentDescription = label
                liveRegion = LiveRegionMode.Polite
            }
            .testTag(TERMINAL_STATUS_DOT_TAG),
    )
}

/** Translucent floating capsule in top-right corner during immersive fullscreen mode. */
@Composable
internal fun TerminalExitImmersivePill(
    onExit: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val view = LocalView.current
    val label = stringResource(R.string.berry_terminal_exit_fullscreen)
    Surface(
        shape = CircleShape,
        color = Color(0xCC161B22),
        contentColor = TerminalChromeOnSurface,
        border = BorderStroke(1.dp, Color(0x4DFFFFFF)),
        modifier = modifier
            .clip(CircleShape)
            .clickable(role = Role.Button) {
                performTerminalKeyHaptic(view)
                onExit()
            }
            .testTag("terminal-exit-immersive"),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Icon(
                imageVector = HapiIcons.ComposerCollapse,
                contentDescription = null,
                tint = TerminalChromeOnSurface,
                modifier = Modifier.size(14.dp),
            )
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall.copy(fontSize = 11.sp),
                color = TerminalChromeOnSurface,
                maxLines = 1,
            )
        }
    }
}

/** Collapsible in-buffer search strip with match counter and prev/next jump buttons. */
@Composable
internal fun TerminalSearchBar(
    query: String,
    matchCount: Int,
    activeMatchIndex: Int,
    onQueryChange: (String) -> Unit,
    onPrevious: () -> Unit,
    onNext: () -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val view = LocalView.current
    Surface(
        color = TerminalChromeSurface,
        contentColor = TerminalChromeOnSurface,
        modifier = modifier
            .fillMaxWidth()
            .testTag("terminal-search-bar"),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(44.dp)
                    .padding(horizontal = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .height(32.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .background(TerminalChromeSurfaceElevated)
                        .padding(horizontal = 10.dp),
                    contentAlignment = Alignment.CenterStart,
                ) {
                    if (query.isEmpty()) {
                        Text(
                            text = stringResource(R.string.berry_terminal_search_placeholder),
                            style = TextStyle(
                                fontFamily = FontFamily.Monospace,
                                fontSize = 12.sp,
                                color = TerminalChromeMuted,
                            ),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    BasicTextField(
                        value = query,
                        onValueChange = onQueryChange,
                        singleLine = true,
                        textStyle = TextStyle(
                            fontFamily = FontFamily.Monospace,
                            fontSize = 12.sp,
                            color = TerminalChromeOnSurface,
                        ),
                        cursorBrush = SolidColor(TerminalConnectingColor),
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                        keyboardActions = KeyboardActions(onSearch = { if (matchCount > 0) onNext() }),
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("terminal-search-input"),
                    )
                }
                if (query.isNotEmpty()) {
                    val countText = if (matchCount == 0) "0/0" else "${activeMatchIndex + 1}/$matchCount"
                    Text(
                        text = countText,
                        style = MaterialTheme.typography.labelSmall.copy(
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.sp,
                        ),
                        color = if (matchCount == 0) TerminalErrorColor else TerminalChromeMuted,
                        modifier = Modifier
                            .padding(horizontal = 4.dp)
                            .testTag("terminal-search-count"),
                    )
                }
                IconButton(
                    onClick = {
                        performTerminalKeyHaptic(view)
                        onPrevious()
                    },
                    enabled = matchCount > 0,
                    modifier = Modifier.size(32.dp).testTag("terminal-search-prev"),
                ) {
                    Icon(
                        imageVector = HapiIcons.PreviewArrowUp,
                        contentDescription = stringResource(R.string.berry_terminal_search_prev),
                        tint = if (matchCount > 0) TerminalChromeOnSurface else TerminalChromeMuted.copy(alpha = 0.4f),
                        modifier = Modifier.size(16.dp),
                    )
                }
                IconButton(
                    onClick = {
                        performTerminalKeyHaptic(view)
                        onNext()
                    },
                    enabled = matchCount > 0,
                    modifier = Modifier.size(32.dp).testTag("terminal-search-next"),
                ) {
                    Icon(
                        imageVector = HapiIcons.PreviewArrowDown,
                        contentDescription = stringResource(R.string.berry_terminal_search_next),
                        tint = if (matchCount > 0) TerminalChromeOnSurface else TerminalChromeMuted.copy(alpha = 0.4f),
                        modifier = Modifier.size(16.dp),
                    )
                }
                IconButton(
                    onClick = {
                        performTerminalKeyHaptic(view)
                        onClose()
                    },
                    modifier = Modifier.size(32.dp).testTag("terminal-search-close"),
                ) {
                    Icon(
                        imageVector = HapiIcons.Close,
                        contentDescription = stringResource(R.string.berry_terminal_search_close),
                        tint = TerminalChromeMuted,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(1.dp)
                    .background(TerminalChromeBorder),
            )
        }
    }
}

/**
 * Centered overflow dialog ([HapiChoiceDialog]) consolidating font controls,
 * copy/quote actions, paste, clear screen, and manual reconnect.
 */
@Composable
internal fun TerminalOverflowMenuDialog(
    fontSizeSp: Int,
    hasBufferContent: Boolean,
    canQuoteToChat: Boolean,
    inputEnabled: Boolean,
    canReconnect: Boolean,
    onStepFont: (up: Boolean) -> Unit,
    onResetFont: () -> Unit,
    onCopyVisible: () -> Unit,
    onCopyBuffer: () -> Unit,
    onQuoteBuffer: (() -> Unit)?,
    onPaste: () -> Unit,
    onClearScreen: () -> Unit,
    onReconnect: () -> Unit,
    onDismiss: () -> Unit,
) {
    HapiChoiceDialog(
        onDismissRequest = onDismiss,
        tag = "terminal-overflow-dialog",
    ) {
        HapiMenuHeading(stringResource(R.string.settings_display_terminal_font_size))
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            OutlinedButton(
                onClick = { onStepFont(false) },
                enabled = fontSizeSp > TerminalFontSizes.values.first(),
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
                modifier = Modifier
                    .height(34.dp)
                    .testTag("terminal-font-decrease"),
            ) {
                Text(stringResource(R.string.terminal_font_decrease))
            }
            Text(
                text = stringResource(R.string.settings_display_terminal_font_option, fontSizeSp),
                style = MaterialTheme.typography.labelLarge.copy(fontFamily = FontFamily.Monospace),
                textAlign = TextAlign.Center,
                modifier = Modifier
                    .weight(1f)
                    .testTag("terminal-font-current"),
                maxLines = 1,
            )
            OutlinedButton(
                onClick = { onStepFont(true) },
                enabled = fontSizeSp < TerminalFontSizes.values.last(),
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
                modifier = Modifier
                    .height(34.dp)
                    .testTag("terminal-font-increase"),
            ) {
                Text(stringResource(R.string.terminal_font_increase))
            }
            TextButton(
                onClick = onResetFont,
                enabled = fontSizeSp != TerminalFontSizes.DEFAULT,
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                modifier = Modifier
                    .height(34.dp)
                    .testTag("terminal-font-reset"),
            ) {
                Text(stringResource(R.string.berry_terminal_font_reset))
            }
        }
        HapiMenuSeparator()
        HapiMenuHeading(stringResource(R.string.berry_terminal_actions_section))
        HapiMenuItem(
            text = { Text(stringResource(R.string.terminal_copy_visible)) },
            leadingIcon = { Icon(HapiIcons.Copy, contentDescription = null, modifier = Modifier.size(16.dp)) },
            enabled = hasBufferContent,
            modifier = Modifier.testTag("terminal-menu-copy-visible"),
            onClick = {
                onCopyVisible()
                onDismiss()
            },
        )
        HapiMenuItem(
            text = { Text(stringResource(R.string.terminal_copy_buffer)) },
            leadingIcon = { Icon(HapiIcons.Copy, contentDescription = null, modifier = Modifier.size(16.dp)) },
            enabled = hasBufferContent,
            modifier = Modifier.testTag("terminal-menu-copy-buffer"),
            onClick = {
                onCopyBuffer()
                onDismiss()
            },
        )
        if (onQuoteBuffer != null) {
            HapiMenuItem(
                text = { Text(stringResource(R.string.terminal_to_agent_buffer)) },
                leadingIcon = { Icon(HapiIcons.Message, contentDescription = null, modifier = Modifier.size(16.dp)) },
                enabled = canQuoteToChat && hasBufferContent,
                modifier = Modifier.testTag("terminal-menu-quote-buffer"),
                onClick = {
                    onQuoteBuffer()
                    onDismiss()
                },
            )
        }
        HapiMenuSeparator()
        HapiMenuItem(
            text = { Text(stringResource(R.string.terminal_paste)) },
            leadingIcon = { Icon(HapiIcons.ToolClipboard, contentDescription = null, modifier = Modifier.size(16.dp)) },
            enabled = inputEnabled,
            modifier = Modifier.testTag("terminal-menu-paste"),
            onClick = {
                onPaste()
                onDismiss()
            },
        )
        HapiMenuItem(
            text = { Text(stringResource(R.string.berry_terminal_clear_screen)) },
            leadingIcon = { Icon(HapiIcons.Trash, contentDescription = null, modifier = Modifier.size(16.dp)) },
            modifier = Modifier.testTag("terminal-menu-clear"),
            onClick = {
                onClearScreen()
                onDismiss()
            },
        )
        HapiMenuItem(
            text = { Text(stringResource(R.string.berry_terminal_reconnect)) },
            leadingIcon = { Icon(HapiIcons.Refresh, contentDescription = null, modifier = Modifier.size(16.dp)) },
            enabled = canReconnect,
            modifier = Modifier.testTag("terminal-menu-reconnect"),
            onClick = {
                onReconnect()
                onDismiss()
            },
        )
    }
}
