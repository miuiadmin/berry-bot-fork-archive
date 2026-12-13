package app.hapi.companion.feature.terminal

import android.os.Build
import android.view.HapticFeedbackConstants
import android.view.View
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text

internal const val INPUT_MODE_COMMAND = "command"
internal const val INPUT_MODE_DIRECT = "direct"

private val StickyCtrlActiveBg = Color(0xFF2563EB)
private val StickyAltActiveBg = Color(0xFFD97706)

/** Crisp 24dp keyboard glyph for the quick-bar IME toggle (no material-icons-extended dep). */
private val TerminalKeyboardGlyph: ImageVector by lazy {
    ImageVector.Builder(
        name = "TerminalKeyboard",
        defaultWidth = 24.dp,
        defaultHeight = 24.dp,
        viewportWidth = 24f,
        viewportHeight = 24f,
    ).apply {
        addPath(
            pathData = addPathNodes(
                "M3 6 h18 a2 2 0 0 1 2 2 v8 a2 2 0 0 1 -2 2 H3 a2 2 0 0 1 -2 -2 V8 a2 2 0 0 1 2 -2 z " +
                    "M6 10 h.01 M10 10 h.01 M14 10 h.01 M18 10 h.01 " +
                    "M7 14 h10",
            ),
            fill = null,
            stroke = SolidColor(Color.Black),
            strokeLineWidth = 1.8f,
            strokeLineCap = StrokeCap.Round,
            strokeLineJoin = StrokeJoin.Round,
        )
    }.build()
}

/** Tactile key-tap haptic guarded by Android API level. */
internal fun performTerminalKeyHaptic(view: View) {
    runCatching {
        val constant = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            HapticFeedbackConstants.KEYBOARD_PRESS
        } else {
            HapticFeedbackConstants.KEYBOARD_TAP
        }
        view.performHapticFeedback(constant)
    }
}

/** Distinct confirmation haptic for sticky modifier toggles & drawer/zoom steps. */
internal fun performTerminalToggleHaptic(view: View) {
    runCatching {
        val constant = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            HapticFeedbackConstants.CONFIRM
        } else {
            HapticFeedbackConstants.CLOCK_TICK
        }
        view.performHapticFeedback(constant)
    }
}

/**
 * Mobile-first terminal input accessory:
 * - Default ~44dp single-row horizontal quick-key bar (`Esc | Tab | Ctrl | Alt | Ctrl+C | ↑ | ↓ | ← | → | | | / | -`)
 *   with pinned Keyboard toggle and More/Command drawer toggle.
 * - Zero-height focus proxy for Direct IME input (no extra 48dp box), preserving `terminal-direct-input`.
 * - Expandable drawer revealing Command multi-line draft + templates and the full Direct key pages.
 */
@Composable
internal fun TerminalInputArea(
    state: TerminalUiState,
    onWrite: (String) -> Unit,
    modifier: Modifier = Modifier,
    directInputController: TerminalDirectInputController? = null,
    onPasteRequest: (() -> Unit)? = null,
    initialInputMode: String = INPUT_MODE_DIRECT,
    initialDrawerExpanded: Boolean = false,
) {
    val inputEnabled = state.session.active && state.session.supported && state.status == TerminalStatus.Connected
    var inputMode by rememberSaveable(initialInputMode) { mutableStateOf(initialInputMode) }
    var drawerExpanded by rememberSaveable(initialDrawerExpanded) { mutableStateOf(initialDrawerExpanded) }
    var directPage by rememberSaveable { mutableStateOf(DIRECT_KEY_PAGE_IDS.first()) }
    var commandDraft by remember { mutableStateOf("") }
    var manualPasteOpen by rememberSaveable { mutableStateOf(false) }

    // Sticky Ctrl/Alt (screen-local; a disconnect, rotation, or mode switch clears them).
    var ctrlActive by remember(inputEnabled, inputMode) { mutableStateOf(false) }
    var altActive by remember(inputEnabled, inputMode) { mutableStateOf(false) }

    val localDirectController = remember { TerminalDirectInputController() }
    val activeDirectController = directInputController ?: localDirectController
    val keyboardController = LocalSoftwareKeyboardController.current
    val view = LocalView.current
    val density = LocalDensity.current
    val imeVisible = WindowInsets.ime.getBottom(density) > 0

    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current

    fun resetModifiers() {
        ctrlActive = false
        altActive = false
    }

    fun toggleModifier(mod: String) {
        if (!inputEnabled) return
        performTerminalToggleHaptic(view)
        if (mod == MODIFIER_CTRL) {
            ctrlActive = !ctrlActive
            altActive = false
        } else {
            altActive = !altActive
            ctrlActive = false
        }
    }

    /** Web `writePlainInput`: paste raw text and clear the modifiers instead of applying them. */
    fun pastePlain(text: String) {
        if (!inputEnabled || text.isEmpty()) return
        onWrite(text)
        resetModifiers()
    }

    /** Web `handlePasteAction`: send what the clipboard holds, ignore an empty one, ask when the read failed. */
    fun pasteFromClipboard() {
        if (!inputEnabled) return
        if (onPasteRequest != null) {
            resetModifiers()
            onPasteRequest()
            return
        }
        val read = runCatching { clipboard.getText()?.text }
        when (terminalPastePlan(read.getOrNull(), read.isFailure)) {
            TerminalPastePlan.SEND -> pastePlain(read.getOrNull().orEmpty())
            TerminalPastePlan.IGNORE -> Unit
            TerminalPastePlan.ASK -> manualPasteOpen = true
        }
    }

    /** Quick-key dispatch: apply sticky modifiers, send, consume them. */
    fun dispatch(sequence: String) {
        if (!inputEnabled) return
        val modifierState = ModifierState(ctrl = ctrlActive, alt = altActive)
        onWrite(applyModifierState(sequence, modifierState))
        if (shouldResetModifiers(sequence, modifierState)) resetModifiers()
    }

    fun submitCommand() {
        if (!inputEnabled || commandDraft.trim().isEmpty()) return
        performTerminalToggleHaptic(view)
        onWrite(buildTerminalCommandSequence(commandDraft))
        commandDraft = ""
        resetModifiers()
    }

    Column(modifier = modifier.fillMaxWidth()) {
        // High-contrast armed sticky modifier status chip so the user always sees Ctrl/Alt state.
        if (inputEnabled && (ctrlActive || altActive)) {
            StickyModifierStatusStrip(
                ctrlActive = ctrlActive,
                altActive = altActive,
                onClear = {
                    performTerminalKeyHaptic(view)
                    resetModifiers()
                },
            )
        }

        // Single-row ~44dp accessory bar with zero-height Direct IME focus proxy layered inside.
        Surface(
            color = TerminalChromeSurface,
            contentColor = TerminalChromeOnSurface,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Box(modifier = Modifier.fillMaxWidth()) {
                if (inputMode == INPUT_MODE_DIRECT) {
                    TerminalDirectInput(
                        enabled = inputEnabled,
                        onData = ::dispatch,
                        onPaste = ::pasteFromClipboard,
                        controller = activeDirectController,
                        modifier = Modifier.align(Alignment.BottomStart),
                    )
                }
                Column(modifier = Modifier.fillMaxWidth()) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(1.dp)
                            .background(TerminalChromeBorder),
                    )
                    TerminalQuickKeysRow(
                        enabled = inputEnabled,
                        ctrlActive = ctrlActive,
                        altActive = altActive,
                        imeVisible = imeVisible,
                        drawerExpanded = drawerExpanded,
                        onPressKey = { key ->
                            performTerminalKeyHaptic(view)
                            key.sequence?.let(::dispatch)
                        },
                        onToggleModifier = ::toggleModifier,
                        onToggleKeyboard = {
                            performTerminalKeyHaptic(view)
                            if (imeVisible) {
                                activeDirectController.hideKeyboard()
                                keyboardController?.hide()
                            } else {
                                if (inputMode != INPUT_MODE_DIRECT && !drawerExpanded) {
                                    inputMode = INPUT_MODE_DIRECT
                                }
                                if (inputMode == INPUT_MODE_DIRECT) {
                                    activeDirectController.focusAndShowKeyboard()
                                } else {
                                    keyboardController?.show()
                                }
                            }
                        },
                        onToggleDrawer = {
                            performTerminalToggleHaptic(view)
                            drawerExpanded = !drawerExpanded
                        },
                    )
                }
            }
        }

        if (drawerExpanded) {
            TerminalExpandedDrawer(
                inputMode = inputMode,
                directPage = directPage,
                commandDraft = commandDraft,
                inputEnabled = inputEnabled,
                ctrlActive = ctrlActive,
                altActive = altActive,
                onSelectMode = { mode ->
                    performTerminalKeyHaptic(view)
                    inputMode = mode
                    resetModifiers()
                },
                onSelectDirectPage = { page ->
                    performTerminalKeyHaptic(view)
                    directPage = page
                },
                onCommandDraftChange = { commandDraft = it },
                onSubmitCommand = ::submitCommand,
                onCommandTemplate = { template ->
                    performTerminalKeyHaptic(view)
                    commandDraft = template
                },
                onCommandModeKey = { key ->
                    performTerminalKeyHaptic(view)
                    when (key.sequence) {
                        "\n" -> commandDraft += "\n"
                        else -> key.sequence?.let(::dispatch)
                    }
                },
                onDirectKeyPress = { key ->
                    performTerminalKeyHaptic(view)
                    key.sequence?.let(::dispatch)
                },
                onToggleModifier = ::toggleModifier,
                onPaste = {
                    performTerminalKeyHaptic(view)
                    pasteFromClipboard()
                },
            )
        }
    }

    if (manualPasteOpen) {
        TerminalManualPasteDialog(
            onDismiss = { manualPasteOpen = false },
            onPaste = { text ->
                manualPasteOpen = false
                pastePlain(text)
            },
        )
    }
}

@Composable
private fun StickyModifierStatusStrip(
    ctrlActive: Boolean,
    altActive: Boolean,
    onClear: () -> Unit,
) {
    val accent = if (ctrlActive) StickyCtrlActiveBg else StickyAltActiveBg
    val label = stringResource(
        if (ctrlActive) R.string.berry_terminal_modifier_armed_ctrl else R.string.berry_terminal_modifier_armed_alt,
    )
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(TerminalCanvasBackground)
            .padding(horizontal = 8.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Surface(
            shape = CircleShape,
            color = accent,
            contentColor = Color.White,
            modifier = Modifier
                .clip(CircleShape)
                .clickable(role = Role.Button, onClick = onClear)
                .testTag("terminal-modifier-chip"),
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 10.dp, vertical = 3.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Text(
                    text = label,
                    style = MaterialTheme.typography.labelSmall.copy(
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                    ),
                    color = Color.White,
                )
                Icon(
                    imageVector = HapiIcons.Close,
                    contentDescription = null,
                    tint = Color.White,
                    modifier = Modifier.size(12.dp),
                )
            }
        }
    }
}

@Composable
private fun TerminalQuickKeysRow(
    enabled: Boolean,
    ctrlActive: Boolean,
    altActive: Boolean,
    imeVisible: Boolean,
    drawerExpanded: Boolean,
    onPressKey: (QuickInput) -> Unit,
    onToggleModifier: (String) -> Unit,
    onToggleKeyboard: () -> Unit,
    onToggleDrawer: () -> Unit,
) {
    val barLabel = stringResource(R.string.berry_terminal_quick_keys_bar)
    val keyboardLabel = stringResource(R.string.berry_terminal_keyboard_toggle)
    val drawerLabel = stringResource(R.string.berry_terminal_more_keys)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(44.dp)
            .padding(horizontal = 4.dp)
            .testTag("terminal-quick-keys-bar"),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            modifier = Modifier
                .weight(1f)
                .horizontalScroll(rememberScrollState())
                .semantics { contentDescription = barLabel }
                .padding(horizontal = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            COMPACT_QUICK_BAR_KEYS.forEach { key ->
                val sticky = key.modifier
                if (sticky != null) {
                    val active = (sticky == MODIFIER_CTRL && ctrlActive) ||
                        (sticky == MODIFIER_ALT && altActive)
                    CompactModifierKeycap(
                        label = key.label,
                        description = key.description,
                        modifierId = sticky,
                        enabled = enabled,
                        active = active,
                        onToggle = { onToggleModifier(sticky) },
                    )
                } else {
                    CompactKeycap(
                        label = key.label,
                        description = key.description,
                        enabled = enabled,
                        onClick = { onPressKey(key) },
                    )
                }
            }
        }
        Box(
            modifier = Modifier
                .padding(horizontal = 4.dp)
                .width(1.dp)
                .height(22.dp)
                .background(TerminalChromeBorder),
        )
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            UtilityKeycap(
                active = imeVisible,
                enabled = enabled,
                description = keyboardLabel,
                tag = "terminal-keyboard-toggle",
                onClick = onToggleKeyboard,
            ) {
                Icon(
                    imageVector = TerminalKeyboardGlyph,
                    contentDescription = null,
                    tint = if (imeVisible) Color.White else TerminalChromeOnSurface,
                    modifier = Modifier.size(18.dp),
                )
            }
            UtilityKeycap(
                active = drawerExpanded,
                enabled = true,
                description = drawerLabel,
                tag = "terminal-drawer-toggle",
                onClick = onToggleDrawer,
            ) {
                Icon(
                    imageVector = if (drawerExpanded) HapiIcons.ChevronDown else HapiIcons.Terminal,
                    contentDescription = null,
                    tint = if (drawerExpanded) Color.White else TerminalChromeOnSurface,
                    modifier = Modifier.size(17.dp),
                )
            }
        }
    }
}

@Composable
private fun CompactKeycap(
    label: String,
    description: String,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(7.dp),
        color = TerminalChromeSurfaceElevated,
        contentColor = TerminalChromeOnSurface,
        border = BorderStroke(1.dp, TerminalChromeBorder),
        modifier = Modifier
            .height(34.dp)
            .widthIn(min = 34.dp)
            .clip(RoundedCornerShape(7.dp))
            .alpha(if (enabled) 1f else 0.45f)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = description },
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier.padding(horizontal = 8.dp),
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelMedium.copy(
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                ),
                color = TerminalChromeOnSurface,
                maxLines = 1,
            )
        }
    }
}

@Composable
private fun CompactModifierKeycap(
    label: String,
    description: String,
    modifierId: String,
    enabled: Boolean,
    active: Boolean,
    onToggle: () -> Unit,
) {
    val activeBg = if (modifierId == MODIFIER_CTRL) StickyCtrlActiveBg else StickyAltActiveBg
    val tag = if (modifierId == MODIFIER_CTRL) "terminal-key-ctrl" else "terminal-key-alt"
    Surface(
        shape = RoundedCornerShape(7.dp),
        color = if (active) activeBg else TerminalChromeSurfaceElevated,
        contentColor = if (active) Color.White else TerminalChromeOnSurface,
        border = BorderStroke(1.dp, if (active) activeBg else TerminalChromeBorder),
        modifier = Modifier
            .height(34.dp)
            .widthIn(min = 40.dp)
            .clip(RoundedCornerShape(7.dp))
            .alpha(if (enabled) 1f else 0.45f)
            .clickable(enabled = enabled, role = Role.Switch, onClick = onToggle)
            .semantics {
                toggleableState = if (active) ToggleableState.On else ToggleableState.Off
                contentDescription = description
            }
            .testTag(tag),
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier.padding(horizontal = 8.dp),
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelMedium.copy(
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.sp,
                    fontWeight = if (active) FontWeight.Bold else FontWeight.Medium,
                ),
                color = if (active) Color.White else TerminalChromeOnSurface,
                maxLines = 1,
            )
        }
    }
}

@Composable
private fun UtilityKeycap(
    active: Boolean,
    enabled: Boolean,
    description: String,
    tag: String,
    onClick: () -> Unit,
    content: @Composable () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(7.dp),
        color = if (active) StickyCtrlActiveBg else TerminalChromeSurfaceElevated,
        border = BorderStroke(1.dp, if (active) StickyCtrlActiveBg else TerminalChromeBorder),
        modifier = Modifier
            .size(width = 36.dp, height = 34.dp)
            .clip(RoundedCornerShape(7.dp))
            .alpha(if (enabled) 1f else 0.45f)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = description }
            .testTag(tag),
    ) {
        Box(contentAlignment = Alignment.Center) {
            content()
        }
    }
}

@Composable
private fun TerminalExpandedDrawer(
    inputMode: String,
    directPage: String,
    commandDraft: String,
    inputEnabled: Boolean,
    ctrlActive: Boolean,
    altActive: Boolean,
    onSelectMode: (String) -> Unit,
    onSelectDirectPage: (String) -> Unit,
    onCommandDraftChange: (String) -> Unit,
    onSubmitCommand: () -> Unit,
    onCommandTemplate: (String) -> Unit,
    onCommandModeKey: (QuickInput) -> Unit,
    onDirectKeyPress: (QuickInput) -> Unit,
    onToggleModifier: (String) -> Unit,
    onPaste: () -> Unit,
) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        contentColor = MaterialTheme.colorScheme.onSurface,
        modifier = Modifier
            .fillMaxWidth()
            .testTag("terminal-input-drawer"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            SegmentedRow(
                options = listOf(
                    INPUT_MODE_COMMAND to stringResource(R.string.terminal_input_mode_command),
                    INPUT_MODE_DIRECT to stringResource(R.string.terminal_input_mode_direct),
                ),
                selected = inputMode,
                onSelect = onSelectMode,
                rowLabel = stringResource(R.string.terminal_input_mode),
            )
            if (inputMode == INPUT_MODE_COMMAND) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    OutlinedTextField(
                        value = commandDraft,
                        onValueChange = onCommandDraftChange,
                        placeholder = { Text(stringResource(R.string.terminal_command_placeholder)) },
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 48.dp)
                            .testTag("terminal-command-draft"),
                        enabled = inputEnabled,
                        singleLine = false,
                        maxLines = 3,
                        textStyle = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 13.sp),
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                        keyboardActions = KeyboardActions(onSend = { onSubmitCommand() }),
                    )
                    IconButton(
                        onClick = onSubmitCommand,
                        enabled = inputEnabled && commandDraft.trim().isNotEmpty(),
                        modifier = Modifier.testTag("terminal-command-send"),
                    ) {
                        Icon(
                            Icons.AutoMirrored.Filled.Send,
                            contentDescription = stringResource(R.string.terminal_command_run),
                        )
                    }
                }
                QuickKeyGrid(
                    inputs = BASIC_COMMANDS,
                    enabled = inputEnabled,
                    ctrlActive = false,
                    altActive = false,
                    rowLabel = stringResource(R.string.terminal_command_shortcuts),
                    onPress = { input -> input.sequence?.let(onCommandTemplate) },
                    onToggleModifier = {},
                )
                QuickKeyGrid(
                    inputs = COMMAND_MODE_KEYS,
                    enabled = inputEnabled,
                    ctrlActive = false,
                    altActive = false,
                    rowLabel = stringResource(R.string.terminal_command_input_label),
                    onPress = onCommandModeKey,
                    onToggleModifier = {},
                )
            } else {
                val pasteLabel = stringResource(R.string.terminal_paste)
                SegmentedRow(
                    options = DIRECT_KEY_PAGE_IDS.map { page -> page to stringResource(directPageLabel(page)) },
                    selected = directPage,
                    onSelect = onSelectDirectPage,
                    rowLabel = stringResource(R.string.terminal_direct_pages),
                )
                QuickKeyGrid(
                    inputs = DIRECT_KEY_PAGES[directPage].orEmpty(),
                    enabled = inputEnabled,
                    ctrlActive = ctrlActive,
                    altActive = altActive,
                    rowLabel = stringResource(R.string.terminal_direct_pages),
                    onPress = onDirectKeyPress,
                    onToggleModifier = onToggleModifier,
                    leading = if (directPage == "control") {
                        {
                            OutlinedButton(
                                onClick = onPaste,
                                enabled = inputEnabled,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 36.dp)
                                    .semantics { contentDescription = pasteLabel },
                                contentPadding = PaddingValues(horizontal = 8.dp),
                            ) { Text(pasteLabel) }
                        }
                    } else {
                        null
                    },
                )
            }
        }
    }
}

/**
 * Web `terminal.paste.fallback*`: the clipboard read failed, so the user supplies
 * the text. What is typed is sent verbatim — no trailing carriage return, no
 * sticky modifiers (web `handleManualPasteSubmit` -> `writePlainInput`), and a
 * blank draft cannot be sent.
 */
@Composable
internal fun TerminalManualPasteDialog(onDismiss: () -> Unit, onPaste: (String) -> Unit) {
    var text by remember { mutableStateOf("") }
    HapiAlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.terminal_paste_fallback_title)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    stringResource(R.string.terminal_paste_fallback_description),
                    style = MaterialTheme.typography.bodySmall,
                )
                OutlinedTextField(
                    value = text,
                    onValueChange = { text = it },
                    placeholder = { Text(stringResource(R.string.terminal_paste_placeholder)) },
                    textStyle = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 13.sp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 96.dp, max = 240.dp)
                        .testTag("terminal-paste-input"),
                )
            }
        },
        confirmButton = {
            HapiDialogConfirmButton(
                label = stringResource(R.string.terminal_paste),
                modifier = Modifier.testTag("terminal-paste-confirm"),
                enabled = text.trim().isNotEmpty(),
                onClick = { onPaste(text) },
            )
        },
        dismissButton = {
            HapiDialogDismissButton(label = stringResource(R.string.home_cancel), onClick = onDismiss)
        },
    )
}

@Composable
private fun directPageLabel(page: String): Int = when (page) {
    "control" -> R.string.terminal_direct_page_control
    "navigation" -> R.string.terminal_direct_page_navigation
    "shell" -> R.string.terminal_direct_page_shell
    else -> R.string.terminal_direct_page_symbols
}

/** Web-style segmented selector (two or four options, one selected). */
@Composable
private fun SegmentedRow(
    options: List<Pair<String, String>>,
    selected: String,
    onSelect: (String) -> Unit,
    rowLabel: String,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(38.dp)
            .semantics { contentDescription = rowLabel },
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        options.forEach { (value, label) ->
            val active = value == selected
            val tabSemantics = Modifier.semantics {
                role = Role.Tab
                this.selected = active
            }
            if (active) {
                Button(
                    onClick = { onSelect(value) },
                    modifier = Modifier.weight(1f).then(tabSemantics),
                    contentPadding = PaddingValues(horizontal = 4.dp),
                ) {
                    Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            } else {
                OutlinedButton(
                    onClick = { onSelect(value) },
                    modifier = Modifier.weight(1f).then(tabSemantics),
                    contentPadding = PaddingValues(horizontal = 4.dp),
                ) {
                    Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}

/**
 * Grid of quick keys: 4 per row (web `grid-cols-4`), with an optional leading
 * cell (paste). Modifier toggles carry Switch semantics and high-contrast fill.
 */
@Composable
private fun QuickKeyGrid(
    inputs: List<QuickInput>,
    enabled: Boolean,
    ctrlActive: Boolean,
    altActive: Boolean,
    rowLabel: String,
    onPress: (QuickInput) -> Unit,
    onToggleModifier: (String) -> Unit,
    leading: (@Composable () -> Unit)? = null,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .semantics { contentDescription = rowLabel },
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        val rows = remember(inputs, leading) {
            val cells: List<QuickInput?> = buildList {
                if (leading != null) add(null)
                inputs.forEach { add(it) }
            }
            cells.chunked(4)
        }
        rows.forEach { rowInputs ->
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                rowInputs.forEach { input ->
                    when (input) {
                        null -> Box(modifier = Modifier.weight(1f)) { leading?.invoke() }
                        else -> QuickKeyButton(
                            input = input,
                            enabled = enabled,
                            active = (input.modifier == MODIFIER_CTRL && ctrlActive) ||
                                (input.modifier == MODIFIER_ALT && altActive),
                            modifier = Modifier.weight(1f),
                            onPress = onPress,
                            onToggleModifier = onToggleModifier,
                        )
                    }
                }
                repeat(4 - rowInputs.size) { Box(Modifier.weight(1f)) }
            }
        }
    }
}

@Composable
private fun QuickKeyButton(
    input: QuickInput,
    enabled: Boolean,
    active: Boolean,
    modifier: Modifier = Modifier,
    onPress: (QuickInput) -> Unit,
    onToggleModifier: (String) -> Unit,
) {
    val stickyModifier = input.modifier
    if (stickyModifier != null) {
        val activeBg = if (stickyModifier == MODIFIER_CTRL) StickyCtrlActiveBg else StickyAltActiveBg
        val container = if (active) activeBg else MaterialTheme.colorScheme.surfaceContainerHigh
        val contentColor = if (active) Color.White else MaterialTheme.colorScheme.onSurface
        Surface(
            shape = RoundedCornerShape(18.dp),
            color = container,
            contentColor = contentColor,
            modifier = modifier
                .heightIn(min = 36.dp)
                .clip(RoundedCornerShape(18.dp))
                .alpha(if (enabled) 1f else 0.45f)
                .clickable(enabled = enabled, role = Role.Switch, onClick = { onToggleModifier(stickyModifier) })
                .semantics {
                    toggleableState = if (active) ToggleableState.On else ToggleableState.Off
                    contentDescription = input.description
                },
        ) {
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier.padding(horizontal = 8.dp),
            ) {
                Text(
                    input.label,
                    style = MaterialTheme.typography.labelLarge,
                    color = contentColor,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    } else {
        OutlinedButton(
            onClick = { onPress(input) },
            enabled = enabled,
            modifier = modifier
                .heightIn(min = 36.dp)
                .semantics { contentDescription = input.description },
            contentPadding = PaddingValues(horizontal = 4.dp),
        ) {
            Text(input.label, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}
