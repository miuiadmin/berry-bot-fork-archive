package app.hapi.companion.ui.theme

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text

/**
 * **Berry Design** soft rounded-square icon container (`32.dp`, `10.dp` corner)
 * carrying an `18.dp` monochrome outline glyph.
 */
@Composable
fun BerryIconChip(
    icon: ImageVector,
    modifier: Modifier = Modifier,
    destructive: Boolean = false,
    tint: Color = if (destructive) {
        HapiPalette.red500
    } else {
        MaterialTheme.hapiTokens.fg.copy(alpha = 0.86f)
    },
) {
    val tokens = MaterialTheme.hapiTokens
    Box(
        modifier = modifier
            .size(BerryDesign.IconChipSize)
            .clip(BerryDesign.IconChipShape)
            .background(BerryDesign.iconChipFill(tokens, destructive)),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = tint,
            modifier = Modifier.size(18.dp),
        )
    }
}

/**
 * **Berry Design** inset hairline divider inside a `24.dp` grouped card:
 * - [hasLeadingIcon] = `true`: `start = 64.dp, end = 18.dp`, cleanly aligned
 *   with the row's label start past the `32.dp` [BerryIconChip] and `14.dp` gap.
 * - [hasLeadingIcon] = `false`: `horizontal = 18.dp`.
 */
@Composable
fun BerryInsetDivider(
    modifier: Modifier = Modifier,
    hasLeadingIcon: Boolean = true,
) {
    HorizontalDivider(
        modifier = modifier.padding(
            start = if (hasLeadingIcon) 64.dp else 18.dp,
            end = 18.dp,
        ),
        thickness = 0.5.dp,
        color = BerryDesign.insetDivider(MaterialTheme.hapiTokens),
    )
}

/**
 * **Berry Design** grouped list row (`56.dp` min height, `18.dp` side padding).
 *
 * **Hard Alignment Invariant**:
 * - Never apply `weight(..., fill = false)` to [value] alongside a weighted
 *   [label], which pushes short values and trailing chevrons into the middle
 *   of the card.
 * - Instead, [value] (when present) OR a flexible [Spacer] owns the single
 *   `Modifier.weight(1f)` slot with `TextAlign.End`, pinning every value,
 *   [trailing] widget, and chevron strictly flush to `cardRight - 18.dp`.
 */
@Composable
fun BerryGroupedRow(
    label: String,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    iconTint: Color? = null,
    description: String? = null,
    value: String? = null,
    valueColor: Color? = null,
    showChevron: Boolean = false,
    chevronTag: String? = null,
    valueTag: String? = null,
    enabled: Boolean = true,
    onClick: (() -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
) {
    val tokens = MaterialTheme.hapiTokens
    Row(
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .then(
                if (onClick != null) {
                    Modifier.clickable(enabled = enabled, role = Role.Button, onClick = onClick)
                } else {
                    Modifier
                },
            )
            .then(if (enabled) Modifier else Modifier.alpha(0.5f))
            .padding(horizontal = 18.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (icon != null) {
            BerryIconChip(
                icon = icon,
                tint = iconTint ?: tokens.fg.copy(alpha = 0.86f),
            )
            Spacer(Modifier.width(14.dp))
        }
        if (value != null) {
            Column {
                Text(
                    text = label,
                    style = MaterialTheme.typography.bodyLarge.copy(
                        fontSize = 15.5.sp,
                        fontWeight = FontWeight.Medium,
                    ),
                    color = tokens.fg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (description != null) {
                    Text(
                        text = description,
                        style = MaterialTheme.typography.bodySmall,
                        color = tokens.hint,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(top = 2.dp),
                    )
                }
            }
            Spacer(Modifier.width(12.dp))
            Text(
                text = value,
                style = MaterialTheme.typography.bodyMedium.copy(fontSize = 14.sp),
                color = valueColor ?: tokens.hint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                textAlign = TextAlign.End,
                modifier = Modifier
                    .weight(1f)
                    .then(if (valueTag != null) Modifier.testTag(valueTag) else Modifier),
            )
        } else {
            Column(Modifier.weight(1f)) {
                Text(
                    text = label,
                    style = MaterialTheme.typography.bodyLarge.copy(
                        fontSize = 15.5.sp,
                        fontWeight = FontWeight.Medium,
                    ),
                    color = tokens.fg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (description != null) {
                    Text(
                        text = description,
                        style = MaterialTheme.typography.bodySmall,
                        color = tokens.hint,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(top = 2.dp),
                    )
                }
            }
        }
        if (trailing != null) {
            Spacer(Modifier.width(8.dp))
            trailing()
        }
        if (showChevron) {
            Spacer(Modifier.width(6.dp))
            Icon(
                imageVector = HapiIcons.Chevron,
                contentDescription = null,
                tint = tokens.hint.copy(alpha = 0.72f),
                modifier = Modifier
                    .size(16.dp)
                    .then(if (chevronTag != null) Modifier.testTag(chevronTag) else Modifier),
            )
        }
    }
}

/**
 * **Berry Design** primary/secondary rounded action button (`44.dp` min height,
 * `14.dp` `BerryDesign.ControlShape`).
 */
@Composable
fun BerryActionButton(
    label: String,
    onClick: () -> Unit,
    primary: Boolean,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    val tokens = MaterialTheme.hapiTokens
    val shape = BerryDesign.ControlShape
    val bg = if (primary) tokens.button else BerryDesign.groupedCanvas(tokens)
    val fg = if (primary) tokens.buttonText else tokens.fg
    Box(
        modifier = modifier
            .heightIn(min = 44.dp)
            .clip(shape)
            .background(bg, shape)
            .then(if (!primary) Modifier.border(0.5.dp, BerryDesign.whisperRim(tokens), shape) else Modifier)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .then(if (enabled) Modifier else Modifier.alpha(0.5f))
            .padding(horizontal = 16.dp, vertical = 10.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.bodyMedium.copy(
                fontSize = 14.5.sp,
                fontWeight = FontWeight.SemiBold,
            ),
            color = fg,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}
