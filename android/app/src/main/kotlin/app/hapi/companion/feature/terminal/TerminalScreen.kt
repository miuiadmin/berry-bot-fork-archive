package app.hapi.companion.feature.terminal

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.os.Build
import androidx.compose.foundation.BorderStroke
import androidx.compose.runtime.DisposableEffect
import androidx.core.view.WindowCompat
import app.hapi.companion.ui.theme.hapiTokens
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitLongPressOrCancellation
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.changedToUpIgnoreConsumed
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.LocalViewConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.ReadingColumn
import kotlin.math.abs
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Two-finger pinch scale thresholds for stepping [TerminalFontSizes]. */
internal const val TERMINAL_PINCH_STEP_UP = 1.15f
internal const val TERMINAL_PINCH_STEP_DOWN = 0.87f

/** Maps a cumulative pinch scale ratio to a font-step direction, or null if below threshold. */
internal fun pinchFontStepDirection(cumulativeZoom: Float): Boolean? = when {
    cumulativeZoom >= TERMINAL_PINCH_STEP_UP -> true
    cumulativeZoom <= TERMINAL_PINCH_STEP_DOWN -> false
    else -> null
}

/** Monospace terminal line style with locked 1.25x line height and disabled font padding. */
internal fun terminalLineTextStyle(fontSizeSp: Int): TextStyle = TextStyle(
    fontFamily = app.hapi.companion.ui.theme.HapiTypography.monoFamily,
    fontSize = fontSizeSp.sp,
    lineHeight = (fontSizeSp * 1.25f).sp,
    platformStyle = PlatformTextStyle(includeFontPadding = false),
)

/**
 * Interactive remote terminal: high-contrast dark monospace grid, compact top bar
 * with immersive fullscreen / buffer search / centered overflow menu, and a
 * mobile-first single-row quick-keys accessory bar with expandable drawer.
 */
@Composable
internal fun TerminalScreen(
    viewModel: TerminalViewModel,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    onAppendToComposer: ((String) -> Unit)? = null,
) {
    val state by viewModel.uiState.collectAsState()
    LaunchedEffect(state.exitReturnDue) {
        if (state.exitReturnDue) onBack()
    }

    val selection = remember { TerminalSelectionState() }
    val directInputController = remember { TerminalDirectInputController() }
    var immersive by rememberSaveable { mutableStateOf(false) }
    var menuOpen by rememberSaveable { mutableStateOf(false) }
    var manualPasteOpen by rememberSaveable { mutableStateOf(false) }

    // Collapsible in-buffer search state.
    var searchOpen by rememberSaveable { mutableStateOf(false) }
    var searchQuery by rememberSaveable { mutableStateOf("") }
    var activeMatchIndex by rememberSaveable { mutableStateOf(0) }
    var searchJumpSeq by remember { mutableIntStateOf(0) }

    val displayed = selection.frame ?: state.snapshot
    val searchMatches = remember(displayed, searchOpen, searchQuery) {
        if (searchOpen && searchQuery.isNotEmpty()) findTerminalMatches(displayed.lines, searchQuery) else emptyList()
    }
    val clampedMatchIndex = if (searchMatches.isEmpty()) 0 else activeMatchIndex.coerceIn(0, searchMatches.lastIndex)
    val activeSearchMatch = searchMatches.getOrNull(clampedMatchIndex)
    val scrollToLineRequest = remember(activeSearchMatch, searchJumpSeq) {
        activeSearchMatch?.let { it.lineIndex to searchJumpSeq }
    }

    // Track the live visible row window reported by TerminalGrid so overflow Copy Visible works.
    val visibleRangeRef = remember { arrayOf<() -> IntRange>({ 0..displayed.lines.lastIndex.coerceAtLeast(0) }) }

    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current
    val haptic = LocalHapticFeedback.current
    val inputEnabled = state.session.active && state.session.supported && state.status == TerminalStatus.Connected
    val hasBufferContent = remember(displayed) {
        displayed.lines.any { line -> line.runs.any { it.text.isNotBlank() } }
    }
    val outputDraftLabel = stringResource(R.string.terminal_draft_output_label)

    fun copyFromBuffer(target: TerminalCopyTarget) {
        val range = visibleRangeRef[0].invoke()
        val text = terminalCopyText(displayed, target, range.first, range.last) ?: return
        clipboard.setText(AnnotatedString(text))
        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
    }

    fun pasteFromClipboard() {
        if (!inputEnabled) return
        val read = runCatching { clipboard.getText()?.text }
        when (terminalPastePlan(read.getOrNull(), read.isFailure)) {
            TerminalPastePlan.SEND -> {
                val text = read.getOrNull().orEmpty()
                if (text.isNotEmpty()) viewModel.write(text)
            }
            TerminalPastePlan.IGNORE -> Unit
            TerminalPastePlan.ASK -> manualPasteOpen = true
        }
    }

    TerminalImmersiveSystemBars()

    Scaffold(
        modifier = modifier.fillMaxSize(),
        containerColor = TerminalCanvasBackground,
        contentWindowInsets = WindowInsets(0),
        topBar = {
            Column(modifier = Modifier.fillMaxWidth()) {
                if (!immersive) {
                    TerminalTopBar(
                        title = state.session.title,
                        subtitle = state.session.subtitle ?: viewModel.sessionId,
                        status = state.status,
                        searchOpen = searchOpen,
                        onBack = onBack,
                        onToggleSearch = {
                            if (searchOpen) {
                                searchOpen = false
                                searchQuery = ""
                                activeMatchIndex = 0
                            } else {
                                searchOpen = true
                            }
                        },
                        onEnterImmersive = { immersive = true },
                        onOpenMenu = { menuOpen = true },
                    )
                }
                if (searchOpen) {
                    TerminalSearchBar(
                        query = searchQuery,
                        matchCount = searchMatches.size,
                        activeMatchIndex = clampedMatchIndex,
                        onQueryChange = { next ->
                            searchQuery = next
                            activeMatchIndex = 0
                            searchJumpSeq++
                        },
                        onPrevious = {
                            if (searchMatches.isNotEmpty()) {
                                activeMatchIndex = if (clampedMatchIndex <= 0) {
                                    searchMatches.lastIndex
                                } else {
                                    clampedMatchIndex - 1
                                }
                                searchJumpSeq++
                            }
                        },
                        onNext = {
                            if (searchMatches.isNotEmpty()) {
                                activeMatchIndex = if (clampedMatchIndex >= searchMatches.lastIndex) {
                                    0
                                } else {
                                    clampedMatchIndex + 1
                                }
                                searchJumpSeq++
                            }
                        },
                        onClose = {
                            searchOpen = false
                            searchQuery = ""
                            activeMatchIndex = 0
                        },
                        modifier = if (immersive) Modifier.statusBarsPadding() else Modifier,
                    )
                }
            }
        },
        bottomBar = {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(TerminalChromeSurface),
            ) {
                ReadingColumn {
                    Column(Modifier.fillMaxWidth().navigationBarsPadding().imePadding()) {
                        TerminalInputArea(
                            state = state,
                            onWrite = viewModel::write,
                            directInputController = directInputController,
                            onPasteRequest = ::pasteFromClipboard,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }
        },
    ) { padding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding),
        ) {
            Column(modifier = Modifier.fillMaxSize()) {
                TerminalBanners(state = state, onRetry = viewModel::retry)
                if (state.session.supported) {
                    TerminalGrid(
                        state = state,
                        onGridMeasured = viewModel::onGridMeasured,
                        linksEnabled = true,
                        copyActions = false,
                        selection = selection,
                        onQuoteSelection = onAppendToComposer,
                        onStepFont = viewModel::stepFont,
                        onCanvasTap = { directInputController.focusAndShowKeyboard() },
                        searchMatches = searchMatches,
                        activeSearchMatch = activeSearchMatch,
                        scrollToLineRequest = scrollToLineRequest,
                        onVisibleRangeProvider = { provider -> visibleRangeRef[0] = provider },
                        modifier = Modifier
                            .fillMaxWidth()
                            .weight(1f)
                            .then(if (immersive && !searchOpen) Modifier.statusBarsPadding() else Modifier),
                    )
                } else {
                    UnsupportedBody(modifier = Modifier.weight(1f))
                }
            }

            if (immersive) {
                TerminalExitImmersivePill(
                    onExit = { immersive = false },
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .then(if (!searchOpen) Modifier.statusBarsPadding() else Modifier)
                        .padding(top = 8.dp, end = 10.dp),
                )
            }
        }
    }

    if (menuOpen) {
        TerminalOverflowMenuDialog(
            fontSizeSp = state.fontSizeSp,
            hasBufferContent = hasBufferContent,
            canQuoteToChat = state.session.supported,
            inputEnabled = inputEnabled,
            canReconnect = state.session.supported && (state.session.active || !state.session.loaded),
            onStepFont = viewModel::stepFont,
            onResetFont = viewModel::resetFont,
            onCopyVisible = { copyFromBuffer(TerminalCopyTarget.VISIBLE) },
            onCopyBuffer = { copyFromBuffer(TerminalCopyTarget.BUFFER) },
            onQuoteBuffer = onAppendToComposer?.let { append ->
                {
                    terminalBufferText(displayed.lines).takeIf { it.isNotBlank() }?.let { text ->
                        append(formatTerminalDraft(text, outputDraftLabel))
                    }
                }
            },
            onPaste = ::pasteFromClipboard,
            onClearScreen = viewModel::clearScreen,
            onReconnect = viewModel::retry,
            onDismiss = { menuOpen = false },
        )
    }

    if (manualPasteOpen) {
        TerminalManualPasteDialog(
            onDismiss = { manualPasteOpen = false },
            onPaste = { text ->
                manualPasteOpen = false
                if (inputEnabled && text.isNotEmpty()) viewModel.write(text)
            },
        )
    }
}

// ------------------------------------------------------------------ banners --

@Composable
internal fun TerminalBanners(state: TerminalUiState, onRetry: () -> Unit) {
    if (!state.session.loaded && state.session.loadError != null) {
        val message = if (state.session.loadError == TERMINAL_SESSION_LOAD_FAILED_SENTINEL) {
            stringResource(R.string.berry_terminal_session_load_failed)
        } else {
            state.session.loadError
        }
        ErrorBanner(
            text = message,
            retryLabel = stringResource(R.string.terminal_retry),
            onRetry = onRetry,
            tag = "terminal-session-load-error-banner",
        )
    }
    if (state.session.loaded && !state.session.active) {
        InfoBanner(text = stringResource(R.string.terminal_inactive))
    }
    if (!state.session.supported) {
        ErrorBanner(
            text = stringResource(R.string.terminal_unsupported),
            retryLabel = null,
            onRetry = onRetry,
        )
    }
    val status = state.status
    if (status is TerminalStatus.Reconnecting && state.session.supported) {
        val text = if (status.reason.isBlank()) {
            stringResource(R.string.berry_terminal_reconnecting_banner)
        } else {
            stringResource(R.string.berry_terminal_reconnecting_banner_reason, status.reason)
        }
        ReconnectingBanner(
            text = text,
            retryLabel = if (state.session.active) stringResource(R.string.berry_terminal_retry_now) else null,
            onRetry = onRetry,
        )
    }
    if (status is TerminalStatus.Error && state.session.supported) {
        ErrorBanner(
            text = terminalErrorText(status.message, stringResource(R.string.terminal_startup_timeout)),
            retryLabel = if (state.session.active) stringResource(R.string.terminal_retry) else null,
            onRetry = onRetry,
            tag = "terminal-error-banner",
        )
    }
    state.exitInfo?.let { exit -> InfoBanner(text = exitBannerText(exit)) }
}

/**
 * The view model keeps the web's English sentences (they are the wire's own
 * words, and the tests assert them); the one sentence the app itself reports —
 * a `terminal:create` the hub never answered — is the app's to translate, so the
 * banner says [startupTimeout] in the reader's language instead.
 */
internal fun terminalErrorText(message: String, startupTimeout: String): String =
    if (message == TERMINAL_STARTUP_TIMEOUT_MESSAGE) startupTimeout else message

@Composable
private fun exitBannerText(exit: TerminalExitInfo): String = when {
    exit.code != null && exit.signal != null ->
        stringResource(R.string.terminal_exited_with_code_and_signal, exit.code, exit.signal)
    exit.code != null -> stringResource(R.string.terminal_exited_with_code, exit.code)
    else -> stringResource(R.string.terminal_exited)
}

@Composable
private fun InfoBanner(text: String) {
    Surface(
        color = TerminalChromeSurfaceElevated,
        contentColor = TerminalChromeMuted,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.labelMedium,
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
        )
    }
}

@Composable
private fun ReconnectingBanner(text: String, retryLabel: String?, onRetry: () -> Unit) {
    Surface(
        color = Color(0xFF2B220B),
        contentColor = TerminalConnectingColor,
        modifier = Modifier
            .fillMaxWidth()
            .testTag("terminal-reconnecting-banner"),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.padding(start = 12.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .background(TerminalConnectingColor, CircleShape),
                )
                Text(
                    text = text,
                    style = MaterialTheme.typography.labelMedium,
                    color = TerminalConnectingColor,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .weight(1f)
                        .padding(horizontal = 10.dp),
                )
                if (retryLabel != null) {
                    TextButton(
                        onClick = onRetry,
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 2.dp),
                        modifier = Modifier.height(32.dp).testTag("terminal-reconnecting-retry"),
                    ) {
                        Text(retryLabel, color = TerminalConnectingColor)
                    }
                }
            }
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(1.dp)
                    .background(TerminalConnectingColor.copy(alpha = 0.25f)),
            )
        }
    }
}

@Composable
private fun ErrorBanner(
    text: String,
    retryLabel: String?,
    onRetry: () -> Unit,
    tag: String? = null,
) {
    Surface(
        color = MaterialTheme.colorScheme.errorContainer,
        contentColor = MaterialTheme.colorScheme.onErrorContainer,
        modifier = Modifier
            .fillMaxWidth()
            .then(if (tag != null) Modifier.testTag(tag) else Modifier),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = text,
                style = MaterialTheme.typography.labelMedium,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .weight(1f)
                    .padding(start = 16.dp, top = 8.dp, bottom = 8.dp),
            )
            if (retryLabel != null) {
                TextButton(onClick = onRetry) { Text(retryLabel) }
            }
        }
    }
}

@Composable
private fun TerminalImmersiveSystemBars() {
    val view = LocalView.current
    val isAppDark = MaterialTheme.hapiTokens.isDark
    DisposableEffect(view, isAppDark) {
        val window = view.context.findTerminalHostActivity()?.window
        val controller = window?.let { WindowCompat.getInsetsController(it, view) }
        val prevLightStatus = controller?.isAppearanceLightStatusBars
        val prevLightNav = controller?.isAppearanceLightNavigationBars
        if (window != null && controller != null) {
            runCatching {
                controller.isAppearanceLightStatusBars = false
                controller.isAppearanceLightNavigationBars = false
                @Suppress("DEPRECATION")
                window.statusBarColor = android.graphics.Color.TRANSPARENT
                @Suppress("DEPRECATION")
                window.navigationBarColor = android.graphics.Color.TRANSPARENT
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    window.isStatusBarContrastEnforced = false
                    window.isNavigationBarContrastEnforced = false
                }
            }
        }
        onDispose {
            if (controller != null) {
                runCatching {
                    controller.isAppearanceLightStatusBars = prevLightStatus ?: !isAppDark
                    controller.isAppearanceLightNavigationBars = prevLightNav ?: !isAppDark
                }
            }
        }
    }
}

private tailrec fun Context.findTerminalHostActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findTerminalHostActivity()
    else -> null
}

@Composable
private fun UnsupportedBody(modifier: Modifier = Modifier) {
    Box(
        modifier = modifier
            .fillMaxWidth()
            .background(TerminalCanvasBackground),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = stringResource(R.string.terminal_unsupported),
            style = MaterialTheme.typography.bodyMedium,
            color = TerminalChromeMuted,
        )
    }
}

// --------------------------------------------------------------------- grid --

/**
 * Shared by [TerminalScreen] and the chat-embedded [AgentTerminalPanel]:
 * fixed dark monospace cell grid (`Color(0xFF0D1117)`), auto-scroll with
 * jump-to-bottom pill, long-press cross-row selection with floating action bar,
 * optional two-finger pinch-to-zoom font control, and search match highlights.
 */
@Composable
internal fun TerminalGrid(
    state: TerminalUiState,
    onGridMeasured: (cols: Int, rows: Int) -> Unit,
    linksEnabled: Boolean = false,
    modifier: Modifier = Modifier,
    /** Show the fixed [TerminalCopyActions] row above the grid (used by AgentTerminalPanel). */
    copyActions: Boolean = false,
    /** Long press a cell to select, drag to extend, copy or quote the span. */
    selectionEnabled: Boolean = true,
    /** The screen's selection; null -> the grid keeps its own. */
    selection: TerminalSelectionState? = null,
    /** Optional composer quote callback surfaced in the floating selection bar. */
    onQuoteSelection: ((String) -> Unit)? = null,
    /** Optional two-finger pinch-to-zoom font step callback. */
    onStepFont: ((up: Boolean) -> Unit)? = null,
    /** Optional plain canvas tap callback (e.g. show Direct-mode IME). */
    onCanvasTap: (() -> Unit)? = null,
    /** Optional search hits to highlight across buffer lines. */
    searchMatches: List<TerminalSearchMatch> = emptyList(),
    /** Optional active search hit (highlighted brighter). */
    activeSearchMatch: TerminalSearchMatch? = null,
    /** Request to scroll to a specific line `(lineIndex to requestSeq)`. */
    scrollToLineRequest: Pair<Int, Int>? = null,
    /** Registers a reader for the current visible row index range. */
    onVisibleRangeProvider: ((() -> IntRange) -> Unit)? = null,
) {
    val fontSizeSp = state.fontSizeSp
    val lineStyle = remember(fontSizeSp) { terminalLineTextStyle(fontSizeSp) }
    val textMeasurer = rememberTextMeasurer()
    // Char cell metrics for the current font: measure one monospace glyph at
    // the exact locked text style lines render with, so cols/rows floor-divide true.
    val cellSize = remember(lineStyle) {
        textMeasurer.measure(AnnotatedString("M"), lineStyle).size
    }
    val snapshot = state.snapshot
    val selectionState = selection ?: remember { TerminalSelectionState() }
    val coroutineScope = rememberCoroutineScope()
    val view = LocalView.current
    val touchSlop = LocalViewConfiguration.current.touchSlop

    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current
    val haptic = LocalHapticFeedback.current

    // A held selection shows the frame it was taken from so output cannot move either end.
    val displayed = selectionState.frame ?: snapshot
    val listState = rememberLazyListState()
    val atBottom by remember {
        derivedStateOf {
            val info = listState.layoutInfo
            val lastVisible = info.visibleItemsInfo.lastOrNull()?.index ?: -1
            info.totalItemsCount <= 1 || lastVisible >= info.totalItemsCount - 2
        }
    }

    var hasUnreadOutput by remember { mutableStateOf(false) }
    var lastObservedSnapshot by remember { mutableStateOf(snapshot) }
    LaunchedEffect(snapshot) {
        if (snapshot !== lastObservedSnapshot) {
            lastObservedSnapshot = snapshot
            if (!atBottom && selectionState.frame == null) {
                hasUnreadOutput = true
            }
        }
    }
    LaunchedEffect(atBottom) {
        if (atBottom) hasUnreadOutput = false
    }
    LaunchedEffect(displayed) {
        if (selectionState.frame == null && displayed.lines.isNotEmpty() && atBottom) {
            listState.scrollToItem(displayed.lines.lastIndex)
        }
    }
    LaunchedEffect(scrollToLineRequest) {
        val target = scrollToLineRequest?.first ?: return@LaunchedEffect
        if (target in displayed.lines.indices) {
            listState.scrollToItem(target)
        }
    }

    // Transient font-size HUD overlay shown briefly whenever fontSizeSp changes.
    var fontHudVisible by remember { mutableStateOf(false) }
    var lastFontSizeForHud by remember { mutableIntStateOf(fontSizeSp) }
    LaunchedEffect(fontSizeSp) {
        if (fontSizeSp != lastFontSizeForHud) {
            lastFontSizeForHud = fontSizeSp
            fontHudVisible = true
            delay(1_200L)
            fontHudVisible = false
        }
    }

    // 8dp horizontal padding on each side of TerminalLineText = 16dp total chrome.
    val horizontalChromePx = with(LocalDensity.current) { 16.dp.toPx() }
    val lineInsetPx = with(LocalDensity.current) { 8.dp.toPx() }

    val visibleRange = remember(listState, displayed) {
        {
            val visible = listState.layoutInfo.visibleItemsInfo
            val first = visible.firstOrNull()?.index ?: 0
            val last = visible.lastOrNull()?.index ?: displayed.lines.lastIndex.coerceAtLeast(0)
            first..last
        }
    }
    LaunchedEffect(visibleRange, onVisibleRangeProvider) {
        onVisibleRangeProvider?.invoke(visibleRange)
    }

    val highlight = remember(selectionState.selection, displayed) {
        selectionState.selection
            ?.let { selected -> terminalSelectionSpans(selected, displayed.lines).filter { it.to > it.from } }
            ?.associateBy { it.line }
            .orEmpty()
    }

    val matchesByLine = remember(searchMatches) {
        if (searchMatches.isEmpty()) emptyMap() else searchMatches.groupBy { it.lineIndex }
    }

    fun cellAt(position: Offset): TerminalCellPosition? {
        if (cellSize.width <= 0 || cellSize.height <= 0) return null
        val topInset = listState.layoutInfo.beforeContentPadding.toFloat()
        val rows = listState.layoutInfo.visibleItemsInfo.map { info ->
            TerminalRowWindow(info.index, topInset + info.offset.toFloat(), info.size.toFloat())
        }
        return terminalCellAt(
            lines = displayed.lines,
            rows = rows,
            point = position,
            cellWidth = cellSize.width.toFloat(),
            horizontalPadding = lineInsetPx,
        )
    }

    val currentDisplayed by rememberUpdatedState(displayed)
    val currentCellAt by rememberUpdatedState(::cellAt)
    val currentStepFont by rememberUpdatedState(onStepFont)
    val currentCanvasTap by rememberUpdatedState(onCanvasTap)
    val currentView by rememberUpdatedState(view)
    val selectionQuoteLabel = stringResource(R.string.terminal_draft_selection_label)

    Column(modifier = modifier.fillMaxSize()) {
        if (copyActions) {
            TerminalCopyActions(
                snapshot = displayed,
                visibleRange = visibleRange,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f)
                .background(TerminalCanvasBackground)
                .testTag("terminal-grid")
                .onSizeChanged { size ->
                    if (cellSize.width <= 0 || cellSize.height <= 0) return@onSizeChanged
                    val cols = ((size.width - horizontalChromePx) / cellSize.width)
                        .toInt().coerceAtLeast(1)
                    val rows = (size.height / cellSize.height).toInt().coerceAtLeast(1)
                    if (cols > 0 && rows > 0) onGridMeasured(cols, rows)
                }
                .pointerInput(selectionEnabled) {
                    if (!selectionEnabled) return@pointerInput
                    awaitEachGesture {
                        val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                        val longPress = awaitLongPressOrCancellation(down.id) ?: return@awaitEachGesture
                        currentCellAt(longPress.position)?.let { cell ->
                            selectionState.begin(currentDisplayed, cell)
                        }
                        while (true) {
                            val event = awaitPointerEvent(PointerEventPass.Initial)
                            val change = event.changes.firstOrNull { it.id == longPress.id } ?: break
                            if (change.changedToUpIgnoreConsumed()) {
                                change.consume()
                                selectionState.finish()
                                break
                            }
                            if (change.positionChanged()) {
                                change.consume()
                                currentCellAt(change.position)?.let { cell -> selectionState.extend(cell) }
                            }
                        }
                    }
                }
                .pointerInput(onStepFont != null) {
                    if (onStepFont == null) return@pointerInput
                    awaitEachGesture {
                        awaitFirstDown(requireUnconsumed = false)
                        var cumulativeZoom = 1f
                        var pinching = false
                        while (true) {
                            val event = awaitPointerEvent()
                            val pressed = event.changes.filter { it.pressed }
                            if (pressed.size >= 2) {
                                val zoom = event.calculateZoom()
                                if (zoom != 1f) {
                                    cumulativeZoom *= zoom
                                    val direction = pinchFontStepDirection(cumulativeZoom)
                                    if (direction != null) {
                                        pinching = true
                                        performTerminalToggleHaptic(currentView)
                                        currentStepFont?.invoke(direction)
                                        cumulativeZoom = 1f
                                    }
                                    if (pinching || abs(1f - cumulativeZoom) > 0.04f) {
                                        event.changes.forEach { it.consume() }
                                    }
                                }
                            } else if (pressed.isEmpty()) {
                                break
                            } else if (pinching) {
                                event.changes.forEach { it.consume() }
                            }
                        }
                    }
                }
                .pointerInput(onCanvasTap != null) {
                    if (onCanvasTap == null) return@pointerInput
                    awaitEachGesture {
                        val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Final)
                        val startPos = down.position
                        var moved = false
                        while (true) {
                            val event = awaitPointerEvent(PointerEventPass.Final)
                            if (event.changes.size > 1) {
                                moved = true
                            }
                            val change = event.changes.firstOrNull { it.id == down.id } ?: break
                            if ((change.position - startPos).getDistance() > touchSlop) {
                                moved = true
                            }
                            if (change.changedToUpIgnoreConsumed()) {
                                if (!moved && !change.isConsumed && selectionState.selection == null) {
                                    currentCanvasTap?.invoke()
                                }
                                break
                            }
                        }
                    }
                },
        ) {
            LazyColumn(
                state = listState,
                contentPadding = PaddingValues(vertical = 4.dp),
                modifier = Modifier.fillMaxSize(),
            ) {
                items(count = displayed.lines.size, key = { index -> index }) { index ->
                    TerminalLineText(
                        line = displayed.lines[index],
                        style = lineStyle,
                        cursorVisible = displayed.cursorVisible,
                        linksEnabled = linksEnabled,
                        selection = highlight[index]?.let { span -> span.from until span.to },
                        searchMatches = matchesByLine[index].orEmpty(),
                        activeSearchMatch = activeSearchMatch?.takeIf { it.lineIndex == index },
                    )
                }
            }

            // Floating compact selection action bar (Copy / Quote to chat / Clear).
            if (selectionState.selection != null) {
                FloatingSelectionActionBar(
                    label = stringResource(R.string.terminal_selection_active),
                    onCopy = {
                        selectionState.text()?.let { text ->
                            clipboard.setText(AnnotatedString(text))
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                        }
                    },
                    onQuote = onQuoteSelection?.let { quote ->
                        {
                            selectionState.text()?.takeIf { it.isNotBlank() }?.let { text ->
                                quote(formatTerminalDraft(text, selectionQuoteLabel))
                                selectionState.clear()
                            }
                        }
                    },
                    onClear = { selectionState.clear() },
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .padding(horizontal = 12.dp, vertical = 12.dp),
                )
            } else if (!atBottom && displayed.lines.isNotEmpty()) {
                // Floating "Jump to bottom" capsule with unread output indicator dot.
                JumpToBottomCapsule(
                    hasUnreadOutput = hasUnreadOutput,
                    onClick = {
                        performTerminalKeyHaptic(view)
                        hasUnreadOutput = false
                        coroutineScope.launch {
                            if (displayed.lines.isNotEmpty()) {
                                listState.scrollToItem(displayed.lines.lastIndex)
                            }
                        }
                    },
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(end = 12.dp, bottom = 12.dp),
                )
            }

            // Transient font-size sp HUD shown during pinch/step adjustments.
            if (fontHudVisible) {
                Surface(
                    shape = CircleShape,
                    color = Color(0xD9161B22),
                    contentColor = TerminalChromeOnSurface,
                    border = BorderStroke(1.dp, TerminalChromeBorder),
                    modifier = Modifier
                        .align(Alignment.Center)
                        .testTag("terminal-font-overlay"),
                ) {
                    Text(
                        text = stringResource(R.string.settings_display_terminal_font_option, fontSizeSp),
                        style = MaterialTheme.typography.titleMedium.copy(
                            fontFamily = app.hapi.companion.ui.theme.HapiTypography.monoFamily,
                            fontWeight = FontWeight.SemiBold,
                        ),
                        color = TerminalChromeOnSurface,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                    )
                }
            }
        }
    }
}

/**
 * Compact floating pill bar shown only while cells are selected on the grid:
 * Copy / Quote to chat (when chat is below this route) / Clear.
 */
@Composable
private fun FloatingSelectionActionBar(
    label: String,
    onCopy: () -> Unit,
    onQuote: (() -> Unit)?,
    onClear: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Surface(
        shape = RoundedCornerShape(20.dp),
        color = Color(0xF01F2937),
        contentColor = TerminalChromeOnSurface,
        border = BorderStroke(1.dp, Color(0x3DFFFFFF)),
        shadowElevation = 6.dp,
        modifier = modifier
            .semantics { contentDescription = label }
            .testTag("terminal-selection-bar"),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            TextButton(
                onClick = onCopy,
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                modifier = Modifier.height(34.dp).testTag("terminal-copy-selection"),
            ) {
                Text(
                    stringResource(R.string.terminal_copy_selection),
                    color = TerminalChromeOnSurface,
                    style = MaterialTheme.typography.labelMedium,
                )
            }
            if (onQuote != null) {
                TextButton(
                    onClick = onQuote,
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                    modifier = Modifier.height(34.dp).testTag("terminal-quote-select"),
                ) {
                    Text(
                        stringResource(R.string.terminal_to_agent_selection),
                        color = Color(0xFF93C5FD),
                        style = MaterialTheme.typography.labelMedium,
                    )
                }
            }
            TextButton(
                onClick = onClear,
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                modifier = Modifier.height(34.dp).testTag("terminal-selection-clear"),
            ) {
                Text(
                    stringResource(R.string.terminal_clear_selection),
                    color = TerminalChromeMuted,
                    style = MaterialTheme.typography.labelMedium,
                )
            }
        }
    }
}

@Composable
private fun JumpToBottomCapsule(
    hasUnreadOutput: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val label = stringResource(R.string.berry_terminal_jump_to_bottom)
    val unreadDesc = stringResource(R.string.berry_terminal_new_output)
    Surface(
        shape = CircleShape,
        color = Color(0xEB1F2937),
        contentColor = TerminalChromeOnSurface,
        border = BorderStroke(1.dp, Color(0x3DFFFFFF)),
        shadowElevation = 4.dp,
        modifier = modifier
            .clip(CircleShape)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics {
                contentDescription = if (hasUnreadOutput) "$label, $unreadDesc" else label
            }
            .testTag("terminal-scroll-to-bottom"),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            if (hasUnreadOutput) {
                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .background(TerminalConnectedColor, CircleShape)
                        .testTag("terminal-unread-dot"),
                )
            }
            Icon(
                imageVector = HapiIcons.ChevronDown,
                contentDescription = null,
                tint = TerminalChromeOnSurface,
                modifier = Modifier.size(15.dp),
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

@Composable
private fun TerminalLineText(
    line: TerminalSnapshotLine,
    style: TextStyle,
    cursorVisible: Boolean,
    linksEnabled: Boolean,
    selection: IntRange?,
    searchMatches: List<TerminalSearchMatch>,
    activeSearchMatch: TerminalSearchMatch?,
) {
    val uriHandler = LocalUriHandler.current
    val text = remember(line, cursorVisible, uriHandler, linksEnabled, selection, searchMatches, activeSearchMatch) {
        buildLineAnnotatedString(
            line = line,
            cursorVisible = cursorVisible,
            links = if (linksEnabled) terminalLineLinks(line) else emptyList(),
            onOpenUrl = if (linksEnabled) {
                { url -> runCatching { uriHandler.openUri(url) } }
            } else {
                null
            },
            selection = selection,
            searchMatches = searchMatches,
            activeSearchMatch = activeSearchMatch,
        )
    }
    Text(
        text = text,
        softWrap = false,
        overflow = TextOverflow.Clip,
        style = style,
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 8.dp),
    )
}

/** One clickable http(s) address in a line, as offsets into the line's text. */
internal data class TerminalLineLink(val start: Int, val end: Int, val url: String)

private val TERMINAL_URL_PATTERN = Regex(
    """(https?|HTTPS?):[/]{2}[^\s"'!*(){}|\\^<>`]*[^\s"':,.!?{}|\\^~\[\]`()<>]""",
)

internal fun terminalLineLinks(line: TerminalSnapshotLine): List<TerminalLineLink> {
    val text = buildString { line.runs.forEach { append(it.text) } }
    return TERMINAL_URL_PATTERN.findAll(text)
        .filter { hasTerminalUrlHost(it.value) }
        .map { TerminalLineLink(it.range.first, it.range.last + 1, it.value) }
        .toList()
}

private fun hasTerminalUrlHost(url: String): Boolean {
    val authority = url.substringAfter("://", "")
        .substringBefore('/')
        .substringBefore('?')
        .substringBefore('#')
    return authority.substringAfterLast('@').isNotEmpty()
}

/**
 * Maps emulator runs to styled spans, including bold, faint (0.55f alpha),
 * invisible (transparent fg), italic, underline, strikethrough, inverse,
 * block cursor, clickable http(s) links, selection wash, and search highlights.
 */
internal fun buildLineAnnotatedString(
    line: TerminalSnapshotLine,
    cursorVisible: Boolean,
    links: List<TerminalLineLink> = terminalLineLinks(line),
    onOpenUrl: ((String) -> Unit)? = null,
    selection: IntRange? = null,
    searchMatches: List<TerminalSearchMatch> = emptyList(),
    activeSearchMatch: TerminalSearchMatch? = null,
): AnnotatedString = buildAnnotatedString {
    for (run in line.runs) {
        pushStyle(runSpanStyle(run, cursorVisible))
        append(run.text)
        pop()
    }
    for (link in links) {
        addLink(
            LinkAnnotation.Clickable(
                tag = "terminal-url:${link.url}",
                styles = TerminalUrlLinkStyles,
                linkInteractionListener = onOpenUrl?.let { open -> LinkInteractionListener { open(link.url) } },
            ),
            link.start,
            link.end,
        )
    }
    for (match in searchMatches) {
        val from = match.startChar.coerceIn(0, length)
        val to = match.endChar.coerceIn(from, length)
        if (to > from) {
            val isActive = match == activeSearchMatch
            addStyle(
                if (isActive) {
                    SpanStyle(background = TerminalSearchActiveBackground, color = TerminalCanvasBackground)
                } else {
                    SpanStyle(background = TerminalSearchMatchBackground)
                },
                from,
                to,
            )
        }
    }
    selection?.let { cells ->
        val from = terminalLineCharOffset(line, cells.first).coerceIn(0, length)
        val to = terminalLineCharOffset(line, cells.last + 1).coerceIn(from, length)
        if (to > from) addStyle(SpanStyle(background = TerminalSelectionBackground), from, to)
    }
}

private val TerminalSelectionBackground = Color(0x663B82F6)
private val TerminalSearchMatchBackground = Color(0x55F59E0B)
private val TerminalSearchActiveBackground = Color(0xFFF59E0B)

private val TerminalUrlLinkStyles = TextLinkStyles(
    style = SpanStyle(textDecoration = TextDecoration.Underline),
    hoveredStyle = SpanStyle(textDecoration = TextDecoration.Underline),
    pressedStyle = SpanStyle(textDecoration = TextDecoration.Underline),
)

internal const val TERMINAL_FAINT_ALPHA = 0.55f

private fun runSpanStyle(run: TerminalRun, cursorVisible: Boolean): SpanStyle {
    val style = run.style
    var foreground = style.foreground
    var background = style.background
    if (style.inverse) {
        val swap = foreground
        foreground = if (background is TerminalColor.Default) TerminalColor.Indexed(0) else background
        background = if (swap is TerminalColor.Default) TerminalColor.Indexed(7) else swap
    }
    var fgCompose = composeColor(foreground, defaultForeground = true, bold = style.bold)
    var bgCompose = composeColor(background, defaultForeground = false, bold = style.bold)
    if (style.invisible) {
        fgCompose = Color.Transparent
    } else if (style.faint) {
        fgCompose = fgCompose.copy(alpha = fgCompose.alpha * TERMINAL_FAINT_ALPHA)
    }
    if (run.isCursor && cursorVisible) {
        val swap = fgCompose
        fgCompose = TerminalCursorForeground
        bgCompose = if (swap == TerminalDefaultForeground || swap == Color.Transparent) {
            TerminalCursorBackground
        } else {
            swap.copy(alpha = 1f)
        }
    }
    return SpanStyle(
        color = fgCompose,
        background = bgCompose,
        fontWeight = if (style.bold) FontWeight.Bold else null,
        fontStyle = if (style.italic) FontStyle.Italic else null,
        textDecoration = when {
            style.strikethrough && style.underline ->
                TextDecoration.combine(listOf(TextDecoration.LineThrough, TextDecoration.Underline))
            style.strikethrough -> TextDecoration.LineThrough
            style.underline -> TextDecoration.Underline
            else -> null
        },
    )
}

/** Fixed high-contrast defaults over [TerminalCanvasBackground]. */
private val TerminalDefaultForeground = Color(0xFFD8DEE9)
private val TerminalDefaultBackground = Color.Transparent
private val TerminalCursorForeground = Color(0xFF0D1117)
private val TerminalCursorBackground = Color(0xFFD8DEE9)

private fun composeColor(color: TerminalColor, defaultForeground: Boolean, bold: Boolean): Color = when (color) {
    is TerminalColor.Default -> if (defaultForeground) TerminalDefaultForeground else TerminalDefaultBackground
    is TerminalColor.Indexed -> argb(TerminalPalette.resolveIndexed(color.index, bold))
    is TerminalColor.Rgb -> argb(color.rgb)
}

private fun argb(rgb: Int): Color = Color(0xFF000000.toInt() or rgb)
