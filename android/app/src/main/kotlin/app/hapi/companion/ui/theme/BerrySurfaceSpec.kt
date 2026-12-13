package app.hapi.companion.ui.theme

import androidx.compose.animation.core.SpringSpec
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.ui.components.Text

/**
 * **Berry Design** — the unified Berry-HAPI visual surface, shape, shadow,
 * badge, and iOS-inspired spring motion specification shared across dialogs,
 * floating menus, popovers, toasts, drawers, settings, about, and bot ledger.
 *
 * Key invariants:
 * - Never derive light-mode chip fills via `tokens.subtleBg.copy(alpha = ...)`
 *   because `HapiTokensLight.subtleBg` is semi-transparent black (`alpha = 0.04f`);
 *   overwriting alpha turns it into dark gray/black. Always use [iconChipFill].
 * - Modal dialogs never darken the backdrop (`dimAmount = 0f`), and apply
 *   edge-to-edge full-screen cross-window blur (`decorFitsSystemWindows = false`,
 *   `isNavigationBarContrastEnforced = false`) so complex backgrounds soften
 *   uniformly with zero bottom horizontal seam.
 */
object BerrySurfaceSpec {
    /** Centered modal dialogs (`HapiAlertDialog`, `HapiChoiceDialog`, `ThreadSidePanel` leading edge). */
    val DialogCorner: Dp = 28.dp
    val DialogShape = RoundedCornerShape(DialogCorner)

    /** Floating menus, popovers, date picker, schedule picker, and grouped cards. */
    val CardCorner: Dp = 24.dp
    val CardShape = RoundedCornerShape(CardCorner)

    /** Compact floating cards: toasts, callouts, suggestion popups, inline drawers. */
    val FloatingCorner: Dp = 20.dp
    val FloatingShape = RoundedCornerShape(FloatingCorner)

    /** Interactive rows, dialog buttons, text fields, error banners, and choice tiles. */
    val ControlCorner: Dp = 14.dp
    val ControlShape = RoundedCornerShape(ControlCorner)

    /** Rounded-square icon containers inside action menus and pickers. */
    val IconChipSize: Dp = 32.dp
    val IconChipCorner: Dp = 10.dp
    val IconChipShape = RoundedCornerShape(IconChipCorner)

    /** Soft grouped canvas behind white cards (Settings hub, subpages, About, Bot Ledger). */
    fun groupedCanvas(tokens: HapiTokenSet): Color =
        if (tokens.isDark) tokens.bg else Color(0xFFF6F7F8)

    /** Elevated card/dialog/menu surface fill. */
    fun elevatedSurface(tokens: HapiTokenSet): Color = tokens.dialogBg

    /** Whisper-thin 0.5dp perimeter stroke separating floating cards from bright/dark canvases. */
    fun whisperRim(tokens: HapiTokenSet): Color =
        if (tokens.isDark) Color.White.copy(alpha = 0.10f) else Color.Black.copy(alpha = 0.05f)

    /**
     * Soft inset hairline divider between rows inside a grouped card or menu.
     * Always multiplies existing alpha (`tokens.divider` is already ~8% alpha)
     * rather than overwriting it with a large constant like `0.50f`.
     */
    fun insetDivider(tokens: HapiTokenSet): Color =
        tokens.divider.copy(alpha = (tokens.divider.alpha * if (tokens.isDark) 0.90f else 0.85f).coerceIn(0.04f, 0.16f))

    /**
     * Soft pale-gray (light) / frosted-slate (dark) rounded-square chip behind
     * menu & sheet action icons. Explicitly built from pure white/black alpha
     * so light mode stays whisper-light (`#F1F1F1` over white), never black.
     */
    fun iconChipFill(tokens: HapiTokenSet, destructive: Boolean = false): Color = when {
        destructive -> HapiPalette.red500.copy(alpha = if (tokens.isDark) 0.16f else 0.10f)
        tokens.isDark -> Color.White.copy(alpha = 0.09f)
        else -> Color.Black.copy(alpha = 0.055f)
    }

    /** Refined modern coral-red notification badge fill (never harsh brick red). */
    fun attentionBadgeFill(tokens: HapiTokenSet): Color =
        if (tokens.isDark) Color(0xFFFF453A) else Color(0xFFFF3B30)

    /** Soft circular avatar background for hero headers. */
    fun avatarFill(tokens: HapiTokenSet): Color =
        if (tokens.isDark) Color.White.copy(alpha = 0.12f) else Color(0xFFE5E7EB)

    /** Soft pill badge fill next to hero titles (e.g. version / role chip). */
    fun badgeFill(tokens: HapiTokenSet): Color =
        if (tokens.isDark) Color.White.copy(alpha = 0.10f) else Color(0xFFECEEEF)

    /** Soft track behind segmented pill tabs. */
    fun segmentedTrack(tokens: HapiTokenSet): Color =
        if (tokens.isDark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.055f)

    /** Diffuse ambient shadow tint. */
    fun shadowAmbient(tokens: HapiTokenSet): Color =
        Color.Black.copy(alpha = if (tokens.isDark) 0.42f else 0.10f)

    /** Diffuse spot shadow tint. */
    fun shadowSpot(tokens: HapiTokenSet): Color =
        Color.Black.copy(alpha = if (tokens.isDark) 0.52f else 0.14f)

    /** Snappy, damped iOS-like spring for floating overlays, toasts, menus, and dialogs. */
    fun <T> iosOverlaySpring(dampingRatio: Float = 0.80f, stiffness: Float = 440f): SpringSpec<T> =
        spring(dampingRatio = dampingRatio, stiffness = stiffness)

    /** Lively Telegram/WhatsApp-style spring for outgoing chat message bubble fly-out. */
    fun <T> sendBubbleSpring(): SpringSpec<T> =
        spring(dampingRatio = 0.72f, stiffness = 440f)
}

/** Canonical brand alias for **Berry Design**. */
typealias BerryDesign = BerrySurfaceSpec

/**
 * Berry Design circular count badge:
 * - Single digit (`1..9`): geometrically exact `20.dp × 20.dp` `CircleShape` (never a squashed egg).
 * - Multi-digit (`10..99+`): crisp `20.dp`-tall `CircleShape` capsule with `6.dp` horizontal breathing room.
 * - Uses `includeFontPadding = false` + tabular numerals so the number sits dead-center vertically.
 */
@Composable
fun BerryCountBadge(
    count: Int,
    modifier: Modifier = Modifier,
    contentDescription: String? = null,
    containerColor: Color = BerrySurfaceSpec.attentionBadgeFill(MaterialTheme.hapiTokens),
    contentColor: Color = Color.White,
) {
    val label = if (count > 99) "99+" else count.toString()
    val sizeModifier = if (label.length == 1) {
        Modifier.size(20.dp)
    } else {
        Modifier
            .height(20.dp)
            .defaultMinSize(minWidth = 20.dp)
    }
    Box(
        modifier = modifier
            .then(sizeModifier)
            .clip(CircleShape)
            .background(containerColor, CircleShape)
            .then(if (label.length > 1) Modifier.padding(horizontal = 6.dp) else Modifier)
            .then(
                if (contentDescription != null) {
                    Modifier.semantics { this.contentDescription = contentDescription }
                } else {
                    Modifier
                },
            ),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall.copy(
                fontSize = 11.sp,
                lineHeight = 11.sp,
                fontWeight = FontWeight.SemiBold,
                fontFeatureSettings = "tnum",
                platformStyle = PlatformTextStyle(includeFontPadding = false),
            ),
            color = contentColor,
            maxLines = 1,
        )
    }
}
