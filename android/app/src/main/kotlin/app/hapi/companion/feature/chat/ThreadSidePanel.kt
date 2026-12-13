package app.hapi.companion.feature.chat

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.rememberReducedMotion
import app.hapi.companion.ui.theme.BerryDesign
import app.hapi.companion.ui.theme.hapiTokens
import kotlin.math.roundToInt

/** Legacy width tokens retained for helper/test compatibility. */
internal val THREAD_SIDE_PANEL_SCRIM_STRIP = 48.dp
internal val THREAD_SIDE_PANEL_MAX_WIDTH = 384.dp
internal val PendingPanelEnterEasing = CubicBezierEasing(0.2f, 0f, 0f, 1f)

internal fun threadSidePanelWidth(availableWidth: Dp): Dp =
    (availableWidth - THREAD_SIDE_PANEL_SCRIM_STRIP).coerceAtLeast(0.dp).coerceAtMost(THREAD_SIDE_PANEL_MAX_WIDTH)

/**
 * **Berry Design** bottom slide-up sheet for pending / queued / scheduled
 * conversation messages and session tasks.
 *
 * Slides smoothly upward from the bottom edge over the conversation without
 * altering the transcript or composer layout bounds (preventing any vertical
 * scroll jump when toggled). Tapping the transparent scrim above closes it.
 */
@Composable
internal fun ThreadSidePanel(
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
    sheetTag: String,
    header: @Composable RowScope.() -> Unit,
    body: @Composable ColumnScope.() -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val reducedMotion = rememberReducedMotion()
    val closeLabel = stringResource(R.string.pending_close)
    val sheetShape = RoundedCornerShape(topStart = BerryDesign.DialogCorner, topEnd = BerryDesign.DialogCorner)
    val density = LocalDensity.current

    BoxWithConstraints(modifier.fillMaxSize()) {
        val maxSheetHeight = (maxHeight * 0.72f).coerceAtLeast(240.dp)
        // Transparent click-outside scrim (no heavy dark mask, Berry Design).
        Box(
            Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = if (tokens.isDark) 0.22f else 0.08f))
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    role = Role.Button,
                    onClick = onClose,
                )
                .testTag("thread-side-panel-scrim")
                .semantics { contentDescription = closeLabel },
        )

        val slideFraction = remember(reducedMotion) { Animatable(if (reducedMotion) 0f else 1f) }
        LaunchedEffect(reducedMotion) {
            if (!reducedMotion) {
                slideFraction.animateTo(
                    targetValue = 0f,
                    animationSpec = BerryDesign.iosOverlaySpring(dampingRatio = 0.84f, stiffness = 400f),
                )
            }
        }
        val travelPx = with(density) { maxSheetHeight.toPx() }

        Box(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .widthIn(max = 560.dp)
                .offset { IntOffset(0, (travelPx * slideFraction.value).roundToInt()) }
                .shadow(
                    elevation = 24.dp,
                    shape = sheetShape,
                    clip = false,
                    ambientColor = BerryDesign.shadowAmbient(tokens),
                    spotColor = BerryDesign.shadowSpot(tokens),
                )
                .clip(sheetShape)
                .background(BerryDesign.elevatedSurface(tokens), sheetShape)
                .border(0.5.dp, BerryDesign.whisperRim(tokens), sheetShape)
                // Consume touches inside the sheet without merging child semantics (TalkBack/tests).
                .pointerInput(Unit) {
                    awaitPointerEventScope {
                        while (true) {
                            awaitPointerEvent().changes.forEach { it.consume() }
                        }
                    }
                }
                .testTag(sheetTag),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = maxSheetHeight)
                    .navigationBarsPadding()
                    .imePadding(),
            ) {
                // Berry Design bottom-sheet drag indicator pill.
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 10.dp, bottom = 4.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Box(
                        modifier = Modifier
                            .width(36.dp)
                            .height(4.dp)
                            .clip(CircleShape)
                            .background(BerryDesign.badgeFill(tokens)),
                    )
                }
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 10.dp)
                        .testTag("thread-side-panel-header"),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    content = header,
                )
                HorizontalDivider(
                    modifier = Modifier.padding(horizontal = 16.dp),
                    thickness = 0.5.dp,
                    color = BerryDesign.insetDivider(tokens),
                )
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f, fill = false),
                    content = body,
                )
            }
        }
    }
}

/**
 * A panel's ✕: a 36px circle with a 16px glyph (web `ThreadSidePanelCloseButton`).
 */
@Composable
internal fun ThreadSidePanelCloseButton(onClose: () -> Unit, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    val closeLabel = stringResource(R.string.pending_close)
    Box(
        modifier
            .size(36.dp)
            .clip(CircleShape)
            .background(BerryDesign.iconChipFill(tokens))
            .clickable(onClick = onClose, role = Role.Button)
            .testTag("thread-side-panel-close")
            .semantics(mergeDescendants = true) { contentDescription = closeLabel; role = Role.Button },
        contentAlignment = Alignment.Center,
    ) {
        Icon(HapiIcons.Close, contentDescription = null, tint = tokens.fg, modifier = Modifier.size(16.dp))
    }
}
