package app.hapi.companion.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.Alignment
import androidx.compose.material3.Surface
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogProperties
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens

/**
 * The web client's dialogs and sheets, for the code that still draws with
 * Material's.
 *
 * A web dialog (`components/ui/dialog.tsx`) is the dialog surface
 * (`--app-dialog-bg`) as wide as the screen less 14px at either side (384px
 * on a 412px phone; 512px at most), with 12px corners and a deep shadow, 16px of padding inside; a
 * round 32px close button with a 16px cross in its top right corner, 12px
 * in; its title at 16/24 semibold centered on a phone (40px kept free at
 * either side under the close button); its description at 14/20 in the hint
 * color; and its buttons at the end of a row 16px below the rest, 8px apart.
 * It is its own dialog rather than Material's because Material's padding
 * (24px) cannot be changed.
 */
@Composable
fun HapiAlertDialog(
    onDismissRequest: () -> Unit,
    modifier: Modifier = Modifier,
    confirmButton: (@Composable () -> Unit)? = null,
    dismissButton: (@Composable () -> Unit)? = null,
    icon: (@Composable () -> Unit)? = null,
    title: (@Composable () -> Unit)? = null,
    text: (@Composable () -> Unit)? = null,
    /**
     * A header the dialog is given whole, in the place of [title] and [text] — for one whose title and
     * description share their row with a button (the Codex history import's). It starts where the title
     * would, and the body follows 16px under it (`mt-4`).
     */
    header: (@Composable () -> Unit)? = null,
    /**
     * Something shown rather than said: the dialog's body under its header,
     * 12px below it (`mt-3`), in the foreground colour, at most three
     * quarters of the window high and scrolled inside
     * (`max-h-[75vh] overflow-auto`). A dialog with a body and no buttons
     * has no row of buttons.
     */
    content: (@Composable () -> Unit)? = null,
    showCloseButton: Boolean = true,
    /** The whole last row, for a dialog whose buttons are not simply at its end (the rename dialog's). */
    footer: (@Composable RowScope.() -> Unit)? = null,
    /**
     * A header the web starts at the left (`DialogHeader className="text-left"`: the history-import
     * dialog's): the title and the description begin at the dialog's padding, the 48px before the close
     * button (`pr-12`) kept clear as ever — on a phone too, where the web's other headers are centred.
     */
    headerAlignStart: Boolean = false,
    /**
     * How far the dialog keeps from the screen's edges on a phone. The web's dialog is `w-[calc(100vw-24px)]`
     * — 12px from each edge — under its own maximum; the ones that cap themselves at `max-w-sm` (the rename
     * dialog, the confirmations) come to 384 wide on a 412 phone, 14px from each edge, and that is how every
     * dialog of the app was drawn until 2026-12-05. The history-import dialogs have no such cap: 12px.
     */
    edgeInset: Dp = 20.dp,
) {
    val tokens = MaterialTheme.hapiTokens
    val hint = MaterialTheme.hapi.hint
    // Pillowy modern dialog geometry (28dp corners, diffuse shadow, generous 20dp breathing room, no dimmed backdrop).
    val dialogCorner = 28.dp
    val dialogShape = RoundedCornerShape(dialogCorner)
    val titleStyle = MaterialTheme.typography.titleMedium.copy(
        fontSize = 17.sp,
        lineHeight = 24.sp,
        fontWeight = FontWeight.Bold,
        letterSpacing = (-0.2).sp,
        textAlign = if (headerAlignStart) TextAlign.Start else TextAlign.Center,
    )
    val bodyStyle = MaterialTheme.typography.bodyMedium
    val bodyTop = when {
        header != null -> 16.dp
        title != null || text != null -> 14.dp
        else -> 0.dp
    }
    val innerPadding = if (title == null && text == null && header == null && footer == null && confirmButton == null && dismissButton == null) {
        12.dp
    } else {
        20.dp
    }
    val subtleRim = if (tokens.isDark) Color.White.copy(alpha = 0.10f) else Color.Black.copy(alpha = 0.05f)
    Dialog(
        onDismissRequest = onDismissRequest,
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false,
        ),
    ) {
        DisableDialogWindowAnimation()
        WebDialogScrim()
        val motion = rememberIosPopupMotion(initialScale = 0.94f, initialOffsetY = 12.dp)
        Surface(
            modifier = modifier
                .fillMaxWidth()
                .padding(horizontal = edgeInset, vertical = 24.dp)
                .widthIn(max = 512.dp)
                .graphicsLayer {
                    scaleX = motion.scale
                    scaleY = motion.scale
                    translationY = motion.translationYPx
                    alpha = motion.alpha
                }
                .shadow(
                    elevation = 24.dp,
                    shape = dialogShape,
                    clip = false,
                    ambientColor = Color.Black.copy(alpha = if (tokens.isDark) 0.35f else 0.08f),
                    spotColor = Color.Black.copy(alpha = if (tokens.isDark) 0.45f else 0.16f),
                )
                .testTag("hapi-dialog"),
            shape = dialogShape,
            color = tokens.dialogBg,
            contentColor = tokens.fg,
            border = BorderStroke(0.5.dp, subtleRim),
            shadowElevation = 0.dp,
        ) {
            Box {
                Column(Modifier.padding(innerPadding)) {
                    if (icon != null) {
                        Box(Modifier.align(Alignment.CenterHorizontally).padding(bottom = 16.dp), contentAlignment = Alignment.Center) {
                            CompositionLocalProvider(LocalContentColor provides tokens.fg) { icon() }
                        }
                    }
                    if (header != null) {
                        Box(Modifier.fillMaxWidth()) { header() }
                    }
                    if (title != null) {
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .then(if (headerAlignStart) Modifier else Modifier.heightIn(min = 24.dp))
                                .then(if (headerAlignStart) Modifier.padding(end = 44.dp) else Modifier.padding(horizontal = 36.dp)),
                            contentAlignment = if (headerAlignStart) Alignment.TopStart else Alignment.TopCenter,
                        ) {
                            CompositionLocalProvider(LocalTextStyle provides titleStyle, LocalContentColor provides tokens.fg) { title() }
                        }
                    }
                    if (text != null) {
                        Box(
                            Modifier
                                .padding(top = if (title != null) 8.dp else 0.dp)
                                .then(if (headerAlignStart) Modifier.padding(end = 44.dp) else Modifier),
                        ) {
                            CompositionLocalProvider(LocalTextStyle provides bodyStyle, LocalContentColor provides hint) { text() }
                        }
                    }
                    if (content != null) {
                        BoxWithConstraints(modifier = Modifier.padding(top = bodyTop)) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(max = maxHeight * 0.75f)
                                    .verticalScroll(rememberScrollState()),
                            ) {
                                CompositionLocalProvider(LocalContentColor provides tokens.fg) { content() }
                            }
                        }
                    }
                    if (footer != null || confirmButton != null || dismissButton != null) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(top = 18.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (footer != null) footer() else {
                                dismissButton?.invoke()
                                confirmButton?.invoke()
                            }
                        }
                    }
                }
                if (showCloseButton) {
                    val closeLabel = stringResource(R.string.dialog_close)
                    Box(
                        modifier = Modifier
                            .align(Alignment.TopEnd)
                            .padding(14.dp)
                            .size(32.dp)
                            .clip(CircleShape)
                            .clickable(role = Role.Button, onClick = onDismissRequest)
                            .semantics(mergeDescendants = true) { contentDescription = closeLabel }
                            .testTag("hapi-dialog-close"),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = HapiIcons.X,
                            contentDescription = null,
                            tint = tokens.fg.copy(alpha = 0.72f),
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }
        }
    }
}

/**
 * What a dialog says of a confirm that failed, under what it asked (web
 * `ConfirmDialog` and `RenameSessionDialog`: the dialog stays, and asks
 * again): 14/20 in the red of a tool that failed, on a pale red block with
 * 6px corners and 12px inside — `bg-red-50 p-3 text-sm text-red-600`, which
 * in a dark theme is `bg-red-900` at a fifth with the word in `text-red-400`.
 */
@Composable
fun HapiDialogError(text: String, modifier: Modifier = Modifier) {
    val dark = MaterialTheme.hapiTokens.isDark
    Box(
        modifier
            .fillMaxWidth()
            .testTag("hapi-dialog-error")
            .background(if (dark) HapiPalette.red900.copy(alpha = 0.2f) else HapiPalette.red50, RoundedCornerShape(14.dp))
            .padding(12.dp),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.bodyMedium.copy(textAlign = TextAlign.Start),
            color = if (dark) HapiPalette.red400 else HapiPalette.red600,
        )
    }
}

/** A dialog's way out — the web's secondary button: "Cancel", "Close". */
@Composable
fun HapiDialogDismissButton(label: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true) {
    HapiButton(label = label, onClick = onClick, modifier = modifier, enabled = enabled, variant = HapiButtonVariant.Secondary)
}

/**
 * A dialog's main action: filled ("Save", "Create"), red when it destroys
 * ("Delete", "Remove") — or the secondary look, which the web's plain confirm
 * dialogs give it.
 */
@Composable
fun HapiDialogConfirmButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    variant: HapiButtonVariant = HapiButtonVariant.Filled,
    leading: (@Composable () -> Unit)? = null,
) {
    HapiButton(label = label, onClick = onClick, modifier = modifier, enabled = enabled, variant = variant, leading = leading)
}

/**
 * A menu of choices — the sort & filter view, the hub switcher, a picker's
 * list — drawn as a centred dialog (P7c).
 *
 * The app used to open these as popups anchored under the button that opened
 * them ([HapiMenuSurface] in a `Popup`): on a phone the menu then hangs off
 * one corner of a tall screen, its rows are narrower than the thumb expects,
 * and two of them (the sort & filter menu and the hub switcher) were the only
 * surfaces in the app that did not come up in the middle where the operator
 * was already looking. A centred dialog is the platform's own idiom for "pick
 * one of these", and it is what every other surface here already is
 * ([HapiAlertDialog]).
 *
 * The rows are the menu's own ([HapiMenuItem], [HapiMenuHeading],
 * [HapiMenuSeparator], [HapiMenuDetailItem]), so the wording, the check marks
 * and the colours did not move: only the frame did. The body is the dialog's
 * content slot — at most three quarters of the window, scrolled inside it — and
 * there is no row of buttons: the choice *is* the answer, and a tap outside or
 * back dismisses.
 *
 * [tag], when given, names the column of rows (the surface itself is
 * `hapi-dialog`), which is what a test measures.
 */
@Composable
fun HapiChoiceDialog(
    onDismissRequest: () -> Unit,
    modifier: Modifier = Modifier,
    tag: String? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    HapiAlertDialog(
        onDismissRequest = onDismissRequest,
        modifier = modifier,
        // No title and no close button: the menu's own section headings are what
        // the rows are grouped by, and the scrim, the back gesture and a tap
        // outside are the three ways out a menu has ever had.
        showCloseButton = false,
        content = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .then(if (tag != null) Modifier.testTag(tag) else Modifier),
                content = content,
            )
        },
    )
}
