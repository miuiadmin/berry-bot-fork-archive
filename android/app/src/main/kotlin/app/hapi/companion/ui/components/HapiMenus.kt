package app.hapi.companion.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ProvidableCompositionLocal
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.layout.IntrinsicMeasurable
import androidx.compose.ui.layout.IntrinsicMeasureScope
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.MeasurePolicy
import androidx.compose.ui.layout.MeasureResult
import androidx.compose.ui.layout.MeasureScope
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTokenSet
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import kotlin.math.max

/**
 * The web client's menus, for the code that still draws with Material's.
 *
 * The web has two kinds, and both are one box: the canvas with a hairline
 * and 4px of padding inside it — so its first item starts 5px in — under a
 * shadow, centered on what it belongs to and never closer than 8px to an
 * edge of the screen: an action menu opens 8px under it, above it when there
 * is no room below (`useAnchoredMenu.ts`); a view menu 4px under (`mt-1`).
 *
 * - **An action menu** (`SessionActionMenu`, `GroupActionMenu`,
 *   `FileActionMenu`; [HapiActionMenu]) is 8px-cornered: a heading "More
 *   actions" at 10/15 semibold, then 40px rows 4px apart — 12px in on the
 *   left and 42 on the right, an 18px glyph in the hint color, the label at
 *   16/24 12px after it, 6px corners. What destroys is red.
 * - **A view menu** (`SessionListViewMenu`, the machine filter;
 *   [HapiDropdownMenu]) is 12px-cornered: sections named by a 12/16 semibold
 *   heading in the hint color, rows 36px tall — 10px in at the sides, 8px
 *   above and below — with a 16px slot for a check mark at the start, the
 *   label at 14/20, 8px corners; hairlines between sections, inset 12px.
 *
 * Both are [HapiMenuSurface] in a [Popup]; the surface can be composed on its
 * own, which is how the specimens show it.
 */
enum class HapiMenuKind { Actions, View }

/** An action menu's measures (pillowy 24dp floating card with airy rows and soft icon chips). */
object HapiActionMenuDefaults {
    val Shape = RoundedCornerShape(24.dp)
    val ItemShape = RoundedCornerShape(14.dp)
    val ItemPadding = PaddingValues(start = 10.dp, top = 7.dp, end = 24.dp, bottom = 7.dp)
    val ItemMinHeight: Dp = 46.dp
    val ItemIconContainer: Dp = 32.dp
    val ItemIcon: Dp = 18.dp
    val ItemSpacing: Dp = 12.dp
    /** Between two rows of the menu. */
    val RowGap: Dp = 2.dp
    val HeadingStyle: TextStyle = TextStyle(
        fontSize = 12.sp,
        lineHeight = 16.sp,
        fontWeight = FontWeight.Medium,
        letterSpacing = 0.sp,
        lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None),
    )
}

/** A view menu's measures (pillowy 24dp floating card with crisp medium/semibold rows). */
object HapiMenuDefaults {
    val Shape = RoundedCornerShape(24.dp)
    val ItemShape = RoundedCornerShape(14.dp)
    val ItemPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp)
    val ItemMinHeight: Dp = 44.dp
    /** The slot a check mark sits in, at the start of a row. */
    val ItemSlot: Dp = 18.dp
    /** The same slot in a row that can run to two lines. */
    val ItemSlotTall: Dp = 22.dp
    val ItemSpacing: Dp = 12.dp
    val HeadingStyle: TextStyle
        @Composable get() = MaterialTheme.typography.bodySmall.copy(
            fontSize = 12.sp,
            lineHeight = 16.sp,
            fontWeight = FontWeight.Medium,
        )
}

/** Pillowy elevated floating menu surface: 24dp rounded corners, soft wide ambient shadow, whisper-subtle rim. */
@Composable
fun HapiMenuSurface(kind: HapiMenuKind, modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    val shape = if (kind == HapiMenuKind.Actions) HapiActionMenuDefaults.Shape else HapiMenuDefaults.Shape
    val subtleRim = if (tokens.isDark) Color.White.copy(alpha = 0.10f) else Color.Black.copy(alpha = 0.05f)
    Column(
        modifier = modifier
            .testTag(if (kind == HapiMenuKind.Actions) "hapi-action-menu" else "hapi-view-menu")
            .shadow(
                elevation = 20.dp,
                shape = shape,
                clip = false,
                ambientColor = Color.Black.copy(alpha = if (tokens.isDark) 0.35f else 0.07f),
                spotColor = Color.Black.copy(alpha = if (tokens.isDark) 0.45f else 0.14f),
            )
            .clip(shape)
            .background(tokens.dialogBg, shape)
            .border(0.5.dp, subtleRim, shape)
            .padding(10.dp),
        content = content,
    )
}

/** What a menu is centered on: the composable that opens it, or a point of the window (a long-press). */
sealed interface HapiMenuAnchor {
    data object Here : HapiMenuAnchor
    /**
     * Pixels, in the window's coordinates. [startAligned]: the menu's left edge starts at the point, as the web's
     * `useAnchoredMenu` does with `align: 'start'` for a pointer; otherwise it is centered on the point.
     */
    data class Point(val x: Int, val y: Int, val startAligned: Boolean = false) : HapiMenuAnchor
}

/** Transparent outer shadow safety frame around [HapiMenuSurface] inside [HapiMenuPopup]. */
private val MenuPopupShadowPad: Dp = 22.dp

/**
 * `useAnchoredMenu`: [gap] under the anchor (above it when there is no room
 * below), centered on it, never closer than [margin] to an edge of the window.
 */
internal class HapiMenuPositionProvider(
    private val anchor: HapiMenuAnchor,
    private val gap: Int,
    private val margin: Int,
    private val shadowPad: Int = 0,
) : PopupPositionProvider {
    override fun calculatePosition(
        anchorBounds: IntRect,
        windowSize: IntSize,
        layoutDirection: LayoutDirection,
        popupContentSize: IntSize,
    ): IntOffset {
        val visibleWidth = (popupContentSize.width - shadowPad * 2).coerceAtLeast(0)
        val visibleHeight = (popupContentSize.height - shadowPad * 2).coerceAtLeast(0)
        val (anchorX, anchorY) = when (anchor) {
            HapiMenuAnchor.Here -> anchorBounds.center.x to anchorBounds.bottom
            is HapiMenuAnchor.Point -> anchor.x to anchor.y
        }
        val startAligned = anchor is HapiMenuAnchor.Point && anchor.startAligned
        val spaceBelow = windowSize.height - anchorY
        val spaceAbove = anchorY
        val openAbove = spaceBelow < visibleHeight + gap && spaceAbove > spaceBelow
        val top = if (openAbove) anchorY - visibleHeight - gap else anchorY + gap
        val visibleX = (if (startAligned) anchorX else anchorX - visibleWidth / 2)
            .coerceIn(margin, max(margin, windowSize.width - visibleWidth - margin))
        val visibleY = top.coerceIn(margin, max(margin, windowSize.height - visibleHeight - margin))
        return IntOffset(x = visibleX - shadowPad, y = visibleY - shadowPad)
    }
}

/**
 * How a menu of [kind] is placed against [anchor]: [HapiMenuPositionProvider]
 * with the web's measures — 4px under a view menu (`mt-1`), 8px under an
 * action menu, and never closer than 8px to an edge of the screen, whatever
 * the gap.
 */
internal fun menuPositionProvider(
    kind: HapiMenuKind,
    anchor: HapiMenuAnchor,
    density: Density,
    shadowPad: Int = 0,
): PopupPositionProvider =
    HapiMenuPositionProvider(
        anchor,
        gap = with(density) { (if (kind == HapiMenuKind.Actions) 8.dp else 4.dp).roundToPx() },
        margin = with(density) { 8.dp.roundToPx() },
        shadowPad = shadowPad,
    )

/**
 * Where the popup this is composed in was placed from the top-left of the
 * window that opened it, in pixels — a menu knows where its own window is,
 * which is what a popup opened from inside it needs to place itself on the
 * screen. Null until the window is placed, and outside a menu.
 */
val LocalPopupWindowOffset: ProvidableCompositionLocal<IntOffset?> = compositionLocalOf { null }

/** A provider that also tells where it put the popup and whether it opened above its anchor. */
private class RecordingPositionProvider(
    private val delegate: PopupPositionProvider,
    private val shadowPad: Int = 0,
    private val onPlaced: (IntOffset, Boolean) -> Unit,
) : PopupPositionProvider {
    override fun calculatePosition(anchorBounds: IntRect, windowSize: IntSize, layoutDirection: LayoutDirection, popupContentSize: IntSize): IntOffset =
        delegate.calculatePosition(anchorBounds, windowSize, layoutDirection, popupContentSize).also { pos ->
            val visiblePos = IntOffset(pos.x + shadowPad, pos.y + shadowPad)
            val visibleHeight = (popupContentSize.height - shadowPad * 2).coerceAtLeast(0)
            onPlaced(visiblePos, visiblePos.y + visibleHeight <= anchorBounds.top)
        }
}

@OptIn(ExperimentalComposeUiApi::class)
@Composable
private fun HapiMenuPopup(
    kind: HapiMenuKind,
    expanded: Boolean,
    onDismissRequest: () -> Unit,
    anchor: HapiMenuAnchor,
    modifier: Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    if (!expanded) return
    // `max-h-[calc(100dvh-…-16px)]`: what is left of the screen inside the 8px margins and the gap.
    val configuration = LocalConfiguration.current
    val maxHeight = (configuration.screenHeightDp - 24).dp
    // `w-max max-w-[calc(100vw-16px)]`: as wide as its widest row asks for, and never wider than the screen less 8px at either side.
    val maxWidth = (configuration.screenWidthDp - 16).dp
    // Where this menu's window ends up, for a popup opened from inside it.
    val windowOffset = remember { mutableStateOf<IntOffset?>(null) }
    val openedAbove = remember { mutableStateOf(false) }
    val density = LocalDensity.current
    val shadowPadPx = with(density) { MenuPopupShadowPad.roundToPx() }
    val provider = remember(kind, anchor, density, shadowPadPx) {
        RecordingPositionProvider(
            delegate = menuPositionProvider(kind, anchor, density, shadowPad = shadowPadPx),
            shadowPad = shadowPadPx,
        ) { pos, above ->
            windowOffset.value = pos
            openedAbove.value = above
        }
    }
    Popup(
        onDismissRequest = onDismissRequest,
        properties = PopupProperties(focusable = true, excludeFromSystemGesture = true, clippingEnabled = false),
        popupPositionProvider = provider,
    ) {
        CompositionLocalProvider(LocalPopupWindowOffset provides windowOffset.value) {
            // iOS-style directional spring slide + scale + opacity from the anchor edge.
            val motion = rememberIosPopupMotion(
                initialScale = 0.93f,
                initialOffsetY = if (openedAbove.value) 14.dp else (-14).dp,
            )
            val pivotY = if (openedAbove.value) 1f else 0f
            Box(Modifier.padding(MenuPopupShadowPad)) {
                Box(Modifier.widthIn(max = maxWidth).width(IntrinsicSize.Max)) {
                    HapiMenuSurface(
                        kind,
                        modifier.graphicsLayer {
                            scaleX = motion.scale
                            scaleY = motion.scale
                            translationY = motion.translationYPx
                            alpha = motion.alpha
                            transformOrigin = TransformOrigin(0.5f, pivotY)
                        },
                    ) {
                        Column(Modifier.heightIn(max = maxHeight).verticalScroll(rememberScrollState(0)), content = content)
                    }
                }
            }
        }
    }
}

/**
 * The color of a view menu row's label: red when it destroys, the link color
 * when it is the chosen one (`checked ? 'text-[var(--app-link)]' :
 * 'text-[var(--app-fg)]'`), the foreground otherwise. In the default light
 * and dark themes the link color is the foreground; in OLED and the presets
 * it is its own color, which is what tells them apart.
 */
internal fun menuLabelColor(checked: Boolean?, destructive: Boolean, tokens: HapiTokenSet): Color = when {
    destructive -> HapiPalette.red500
    checked == true -> tokens.link
    else -> tokens.fg
}

// ---------------------------------------------------------------- view menus --

/**
 * A view menu ([HapiMenuKind.View]) opened by the composable that calls this:
 * centered under it. [content] is rows: [HapiMenuItem], [HapiMenuHeading],
 * [HapiMenuSeparator].
 */
@Composable
fun HapiDropdownMenu(
    expanded: Boolean,
    onDismissRequest: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) = HapiMenuPopup(HapiMenuKind.View, expanded, onDismissRequest, HapiMenuAnchor.Here, modifier, content)

/** An action menu ([HapiMenuKind.Actions]) opened by the composable that calls this: centered under it. */
@Composable
fun HapiActionMenu(
    expanded: Boolean,
    onDismissRequest: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) = HapiMenuPopup(HapiMenuKind.Actions, expanded, onDismissRequest, HapiMenuAnchor.Here, modifier, content)

/** An action menu opened at a point that was long-pressed ([anchor], pixels in the window's coordinates). */
@Composable
fun HapiActionMenuAt(
    expanded: Boolean,
    onDismissRequest: () -> Unit,
    anchor: HapiMenuAnchor.Point,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) = HapiMenuPopup(HapiMenuKind.Actions, expanded, onDismissRequest, anchor, modifier, content)

/** A section's name in a view menu: quiet medium hint label with generous breathing room. */
@Composable
fun HapiMenuHeading(text: String, modifier: Modifier = Modifier) {
    Text(
        text = text,
        style = HapiMenuDefaults.HeadingStyle,
        color = MaterialTheme.hapi.hint,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = modifier.padding(start = 14.dp, top = 8.dp, end = 14.dp, bottom = 4.dp),
    )
}

/** A whisper-soft hairline separating sections of a menu. */
@Composable
fun HapiMenuSeparator(modifier: Modifier = Modifier) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 6.dp)) {
        Box(
            Modifier
                .fillMaxWidth()
                .height(0.5.dp)
                .background(app.hapi.companion.ui.theme.BerryDesign.insetDivider(MaterialTheme.hapiTokens))
                .then(modifier),
        )
    }
}

/**
 * One row of a view menu (`MenuRow`): 36px tall, 10px in at the sides, 8px
 * above and below, 8px corners. A row that chooses ([checked] not null)
 * always starts with a 16px slot holding a check mark when it is the chosen
 * one, so every label of the section lines up — and is then in the link
 * color, the check too; [leadingIcon] is drawn in that slot instead when the
 * row does not choose. [trailingIcon] ends the row. A row that destroys
 * ([destructive]) is red.
 */
@Composable
fun HapiMenuItem(
    text: @Composable () -> Unit,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    checked: Boolean? = null,
    leadingIcon: (@Composable () -> Unit)? = null,
    trailingIcon: (@Composable () -> Unit)? = null,
    enabled: Boolean = true,
    destructive: Boolean = false,
) {
    val tokens = MaterialTheme.hapiTokens
    val hint = MaterialTheme.hapi.hint
    val color = menuLabelColor(checked, destructive, tokens)
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(HapiMenuDefaults.ItemShape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .let { if (enabled) it else it.alpha(0.5f) }
            .heightIn(min = HapiMenuDefaults.ItemMinHeight)
            .padding(HapiMenuDefaults.ItemPadding)
            .semantics(mergeDescendants = true) {
                if (!enabled) disabled()
                if (checked != null) this.selected = checked
            },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(HapiMenuDefaults.ItemSpacing),
    ) {
        if (checked != null) {
            Box(Modifier.size(HapiMenuDefaults.ItemSlot), contentAlignment = Alignment.Center) {
                when (checked) {
                    true -> Icon(
                        imageVector = HapiIcons.Check,
                        contentDescription = null,
                        tint = color,
                        modifier = Modifier.size(16.dp),
                    )
                    // A row that is not the chosen one keeps the slot empty.
                    false -> Unit
                }
            }
        } else if (leadingIcon != null) {
            val slotSize = HapiMenuDefaults.ItemSlot
            val chipSize = 30.dp
            val chipCorner = 9.dp
            val chipBg = app.hapi.companion.ui.theme.BerrySurfaceSpec.iconChipFill(tokens)
            val hasIconContent = remember { booleanArrayOf(false) }
            Layout(
                content = {
                    CompositionLocalProvider(LocalContentColor provides hint) {
                        leadingIcon()
                    }
                },
                modifier = Modifier.drawBehind {
                    if (hasIconContent[0]) {
                        val radius = chipCorner.toPx()
                        drawRoundRect(
                            color = chipBg,
                            cornerRadius = CornerRadius(radius, radius),
                        )
                    }
                },
                measurePolicy = remember(slotSize, chipSize) {
                    object : MeasurePolicy {
                        override fun MeasureScope.measure(
                            measurables: List<Measurable>,
                            constraints: Constraints,
                        ): MeasureResult {
                            val hasContent = measurables.isNotEmpty()
                            hasIconContent[0] = hasContent
                            if (!hasContent) {
                                val slotPx = slotSize.roundToPx()
                                return layout(slotPx, slotPx) {}
                            }
                            val chipPx = chipSize.roundToPx()
                            val iconMaxPx = slotSize.roundToPx()
                            val childConstraints = Constraints(maxWidth = iconMaxPx, maxHeight = iconMaxPx)
                            val placeables = measurables.map { it.measure(childConstraints) }
                            return layout(chipPx, chipPx) {
                                placeables.forEach { placeable ->
                                    placeable.placeRelative((chipPx - placeable.width) / 2, (chipPx - placeable.height) / 2)
                                }
                            }
                        }

                        override fun IntrinsicMeasureScope.minIntrinsicWidth(
                            measurables: List<IntrinsicMeasurable>,
                            height: Int,
                        ): Int = (if (measurables.isEmpty()) slotSize else chipSize).roundToPx()

                        override fun IntrinsicMeasureScope.maxIntrinsicWidth(
                            measurables: List<IntrinsicMeasurable>,
                            height: Int,
                        ): Int = (if (measurables.isEmpty()) slotSize else chipSize).roundToPx()

                        override fun IntrinsicMeasureScope.minIntrinsicHeight(
                            measurables: List<IntrinsicMeasurable>,
                            width: Int,
                        ): Int = (if (measurables.isEmpty()) slotSize else chipSize).roundToPx()

                        override fun IntrinsicMeasureScope.maxIntrinsicHeight(
                            measurables: List<IntrinsicMeasurable>,
                            width: Int,
                        ): Int = (if (measurables.isEmpty()) slotSize else chipSize).roundToPx()
                    }
                },
            )
        }
        Box(Modifier.weight(1f, fill = false)) {
            CompositionLocalProvider(
                LocalContentColor provides if (enabled) color else color.copy(alpha = 0.38f),
                LocalTextStyle provides MaterialTheme.typography.bodyLarge.copy(
                    fontSize = 15.sp,
                    lineHeight = 22.sp,
                    fontWeight = FontWeight.Medium,
                ),
            ) { text() }
        }
        trailingIcon?.let {
            Box(Modifier.size(HapiMenuDefaults.ItemSlot), contentAlignment = Alignment.Center) {
                CompositionLocalProvider(LocalContentColor provides hint) { it() }
            }
        }
    }
}

/**
 * One row of a view menu with a line of detail under its label — the machine
 * rows of the web's filter menu (`MachineFilterMenuRow`). As [HapiMenuItem],
 * with [label] at 14/20 and [detail] at 12/16 in the hint color 2px under it;
 * the check slot is 20px tall and everything sits at the top of the row. A
 * chosen row's check mark is in the link color; its label is like the others.
 */
@Composable
fun HapiMenuDetailItem(
    label: @Composable () -> Unit,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    checked: Boolean? = null,
    detail: (@Composable () -> Unit)? = null,
) {
    val tokens = MaterialTheme.hapiTokens
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(HapiMenuDefaults.ItemShape)
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = HapiMenuDefaults.ItemMinHeight)
            .padding(HapiMenuDefaults.ItemPadding)
            .semantics(mergeDescendants = true) { if (checked != null) this.selected = checked },
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(HapiMenuDefaults.ItemSpacing),
    ) {
        Box(
            Modifier.size(HapiMenuDefaults.ItemSlot, HapiMenuDefaults.ItemSlotTall),
            contentAlignment = Alignment.Center,
        ) {
            if (checked == true) {
                Icon(
                    imageVector = HapiIcons.Check,
                    contentDescription = null,
                    tint = tokens.link,
                    modifier = Modifier.size(HapiMenuDefaults.ItemSlot),
                )
            }
        }
        Column(Modifier.weight(1f)) {
            CompositionLocalProvider(
                LocalContentColor provides tokens.fg,
                LocalTextStyle provides MaterialTheme.typography.bodyLarge.copy(
                    fontSize = 15.sp,
                    lineHeight = 22.sp,
                    fontWeight = FontWeight.Medium,
                ),
            ) {
                Box(Modifier) { label() }
            }
            if (detail != null) {
                Box(Modifier.padding(top = 2.dp)) {
                    CompositionLocalProvider(
                        LocalContentColor provides MaterialTheme.hapi.hint,
                        LocalTextStyle provides MaterialTheme.typography.bodySmall,
                    ) { detail() }
                }
            }
        }
    }
}

/**
 * The date row of the web's filter menu (`SessionDateFilterMenuRow`): a
 * check mark while a range is set ([checked]), then [label] and a 12px
 * chevron in the hint color — the label in the link color while a range is
 * set — with 8px in at the right instead of 10.
 */
@Composable
fun HapiMenuDateRow(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    checked: Boolean = false,
) {
    val tokens = MaterialTheme.hapiTokens
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(HapiMenuDefaults.ItemShape)
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = HapiMenuDefaults.ItemMinHeight)
            .padding(start = 14.dp, top = 10.dp, end = 12.dp, bottom = 10.dp)
            .semantics(mergeDescendants = true) {},
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(HapiMenuDefaults.ItemSpacing),
    ) {
        Box(
            Modifier.size(HapiMenuDefaults.ItemSlot, HapiMenuDefaults.ItemSlotTall),
            contentAlignment = Alignment.Center,
        ) {
            if (checked) {
                Icon(
                    imageVector = HapiIcons.Check,
                    contentDescription = null,
                    tint = tokens.link,
                    modifier = Modifier.size(HapiMenuDefaults.ItemSlot),
                )
            }
        }
        Row(
            modifier = Modifier.weight(1f, fill = false),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Box(Modifier) {
                Text(
                    text = label,
                    style = MaterialTheme.typography.bodyLarge.copy(
                        fontSize = 15.sp,
                        lineHeight = 22.sp,
                        fontWeight = FontWeight.Medium,
                    ),
                    color = if (checked) tokens.link else tokens.fg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Icon(
                imageVector = HapiIcons.DateChevron,
                contentDescription = null,
                tint = MaterialTheme.hapi.hint,
                modifier = Modifier.size(12.dp),
            )
        }
    }
}

// -------------------------------------------------------------- action menus --

/** The heading of an action menu: quiet medium hint label. */
@Composable
fun HapiActionMenuHeading(modifier: Modifier = Modifier, text: String = stringResource(R.string.session_more_actions)) {
    Text(
        text = text,
        style = HapiActionMenuDefaults.HeadingStyle,
        color = MaterialTheme.hapi.hint,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = modifier.padding(horizontal = 14.dp, vertical = 6.dp),
    )
}

/**
 * One row of an action menu: airy 46dp pill-rounded row with a soft tinted
 * rounded-square icon chip and crisp 15sp Medium label (Qoder-style popup aesthetic).
 */
@Composable
fun HapiActionMenuItem(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    destructive: Boolean = false,
    enabled: Boolean = true,
    hint: String? = null,
    trailing: (@Composable () -> Unit)? = null,
) {
    val tokens = MaterialTheme.hapiTokens
    val tint = if (destructive) HapiPalette.red500 else tokens.fg
    val glyphTint = if (destructive) HapiPalette.red500 else tokens.fg.copy(alpha = 0.85f)
    val chipFill = when {
        destructive -> HapiPalette.red500.copy(alpha = if (tokens.isDark) 0.16f else 0.10f)
        else -> app.hapi.companion.ui.theme.BerrySurfaceSpec.iconChipFill(tokens)
    }
    Column(modifier.fillMaxWidth().let { if (enabled) it else it.alpha(0.5f) }) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(HapiActionMenuDefaults.ItemShape)
                .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
                .heightIn(min = HapiActionMenuDefaults.ItemMinHeight)
                .padding(HapiActionMenuDefaults.ItemPadding)
                .semantics(mergeDescendants = true) { if (!enabled) disabled() },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(HapiActionMenuDefaults.ItemSpacing),
        ) {
            Box(
                modifier = Modifier
                    .size(HapiActionMenuDefaults.ItemIconContainer)
                    .then(
                        if (icon != null) {
                            Modifier.background(chipFill, RoundedCornerShape(10.dp))
                        } else {
                            Modifier
                        },
                    ),
                contentAlignment = Alignment.Center,
            ) {
                if (icon != null) {
                    Icon(
                        imageVector = icon,
                        contentDescription = null,
                        tint = glyphTint,
                        modifier = Modifier.size(HapiActionMenuDefaults.ItemIcon),
                    )
                }
            }
            Text(
                text = text,
                style = MaterialTheme.typography.bodyLarge.copy(
                    fontSize = 15.sp,
                    lineHeight = 22.sp,
                    fontWeight = FontWeight.Medium,
                ),
                color = tint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            trailing?.invoke()
        }
        if (hint != null) {
            Text(
                text = hint,
                style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 19.5.sp),
                color = MaterialTheme.hapi.hint,
                modifier = Modifier.padding(start = 14.dp, end = 14.dp, bottom = 8.dp).widthIn(max = 288.dp),
            )
        }
    }
}

/**
 * One row of an action menu whose label is not a plain string — matching
 * [HapiActionMenuItem] with soft icon chip and 15sp Medium typography.
 */
@Composable
fun HapiActionMenuRow(
    text: @Composable () -> Unit,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    icon: (@Composable () -> Unit)? = null,
    destructive: Boolean = false,
    enabled: Boolean = true,
) {
    val tokens = MaterialTheme.hapiTokens
    val color = if (destructive) HapiPalette.red500 else tokens.fg
    val glyphTint = if (destructive) HapiPalette.red500 else tokens.fg.copy(alpha = 0.85f)
    val chipFill = when {
        destructive -> HapiPalette.red500.copy(alpha = if (tokens.isDark) 0.16f else 0.10f)
        else -> app.hapi.companion.ui.theme.BerrySurfaceSpec.iconChipFill(tokens)
    }
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(HapiActionMenuDefaults.ItemShape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .let { if (enabled) it else it.alpha(0.5f) }
            .heightIn(min = HapiActionMenuDefaults.ItemMinHeight)
            .padding(HapiActionMenuDefaults.ItemPadding)
            .semantics(mergeDescendants = true) { if (!enabled) disabled() },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(HapiActionMenuDefaults.ItemSpacing),
    ) {
        Box(
            modifier = Modifier
                .size(HapiActionMenuDefaults.ItemIconContainer)
                .then(if (icon != null) Modifier.background(chipFill, RoundedCornerShape(10.dp)) else Modifier),
            contentAlignment = Alignment.Center,
        ) {
            if (icon != null) CompositionLocalProvider(LocalContentColor provides glyphTint) { icon() }
        }
        Box(Modifier.weight(1f, fill = false)) {
            CompositionLocalProvider(
                LocalContentColor provides if (enabled) color else color.copy(alpha = 0.38f),
                LocalTextStyle provides MaterialTheme.typography.bodyLarge.copy(
                    fontSize = 15.sp,
                    lineHeight = 22.sp,
                    fontWeight = FontWeight.Medium,
                ),
            ) { text() }
        }
    }
}

/** Rows of an action menu are 4px apart (`gap-1`); put this between two. */
@Composable
fun HapiActionMenuGap() {
    Spacer(Modifier.height(HapiActionMenuDefaults.RowGap))
}
