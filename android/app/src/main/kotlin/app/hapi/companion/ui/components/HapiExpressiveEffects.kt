package app.hapi.companion.ui.components

import android.graphics.RuntimeShader
import android.os.Build
import androidx.annotation.RequiresApi
import androidx.compose.ui.draw.CacheDrawScope
import androidx.compose.ui.draw.DrawResult
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ShaderBrush
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * Lightweight AGSL shader for API 33+ frosted-glass specular rim/sheen shading.
 * Outputs premultiplied RGBA from a smooth vertical specular highlight falloff.
 */
internal const val FROSTED_GLASS_AGSL_SOURCE: String = """
uniform float2 resolution;
uniform float4 topColor;
uniform float4 bottomColor;

half4 main(float2 fragCoord) {
    float h = max(resolution.y, 1.0);
    float t = clamp(fragCoord.y / h, 0.0, 1.0);
    float highlight = pow(1.0 - t, 2.2);
    float4 c = mix(bottomColor, topColor, highlight);
    return half4(c.rgb * c.a, c.a);
}
"""

/**
 * Theme-adaptive vertical gradient color stops for [drawFrostedGlassRim]:
 *
 * - Dark / OLED surfaces receive a crisp cool-white top specular highlight
 *   fading gently down the vertical perimeter.
 * - Light surfaces receive a bright white top catchlight fading into a subtle
 *   slate edge near the bottom.
 */
internal fun frostedGlassRimStops(isDark: Boolean): Array<Pair<Float, Color>> =
    if (isDark) {
        arrayOf(
            0.00f to Color.White.copy(alpha = 0.24f),
            0.35f to Color.White.copy(alpha = 0.08f),
            1.00f to Color.White.copy(alpha = 0.02f),
        )
    } else {
        arrayOf(
            0.00f to Color.White.copy(alpha = 0.72f),
            0.40f to Color.White.copy(alpha = 0.28f),
            1.00f to Color(0xFF0F172A).copy(alpha = 0.06f),
        )
    }

/**
 * Draws a subtle 1dp frosted-glass top-highlight gradient rim around a rounded
 * surface, cached per size/theme inside [CacheDrawScope].
 *
 * Deliberately a [CacheDrawScope] extension rather than a `Modifier` factory
 * (AGP 8.11.1 Compose lint crashes on `:app` Modifier factory extensions).
 * Use as `Modifier.drawWithCache { drawFrostedGlassRim(cornerRadius, isDark) }`.
 *
 * [inset] shifts the rim inward (e.g. `1.dp` to sit cleanly inside an existing
 * 1dp hairline border without altering the outermost border pixels).
 */
fun CacheDrawScope.drawFrostedGlassRim(
    cornerRadius: Dp,
    isDark: Boolean,
    strokeWidth: Dp = 1.dp,
    inset: Dp = 0.dp,
): DrawResult {
    val strokePx = strokeWidth.toPx()
    val insetPx = inset.toPx() + strokePx / 2f
    val rectWidth = (size.width - insetPx * 2f).coerceAtLeast(0f)
    val rectHeight = (size.height - insetPx * 2f).coerceAtLeast(0f)
    if (strokePx <= 0f || rectWidth <= 0f || rectHeight <= 0f) {
        return onDrawWithContent { drawContent() }
    }
    val maxRadius = minOf(rectWidth, rectHeight) / 2f
    val radiusPx = (cornerRadius.toPx() - insetPx).coerceIn(0f, maxRadius)
    val stops = frostedGlassRimStops(isDark)
    val brush = Brush.verticalGradient(
        *stops,
        startY = insetPx,
        endY = insetPx + rectHeight,
    )
    val stroke = Stroke(width = strokePx)
    val topLeft = Offset(insetPx, insetPx)
    val rectSize = Size(rectWidth, rectHeight)
    val corner = CornerRadius(radiusPx, radiusPx)
    return onDrawWithContent {
        drawContent()
        drawRoundRect(
            brush = brush,
            topLeft = topLeft,
            size = rectSize,
            cornerRadius = corner,
            style = stroke,
        )
    }
}

/** Whether the given platform SDK level supports AGSL [RuntimeShader] (API 33+). */
internal fun supportsAgslRuntimeShader(sdkInt: Int = Build.VERSION.SDK_INT): Boolean =
    sdkInt >= Build.VERSION_CODES.TIRAMISU

/**
 * Compiles an AGSL [RuntimeShader] on API 33+, returning `null` on compilation
 * or runtime failure so callers can safely fall back.
 */
@RequiresApi(Build.VERSION_CODES.TIRAMISU)
internal fun compileRuntimeShaderOrNull(agslSource: String): RuntimeShader? =
    runCatching { RuntimeShader(agslSource) }.getOrNull()

/**
 * Builds a Compose [Brush] backed by an AGSL [RuntimeShader] on API 33+ with
 * optional float array uniforms bound. Returns `null` on API < 33 or whenever
 * shader creation fails.
 */
internal fun createAgslShaderBrushOrNull(
    agslSource: String,
    floatUniforms: Map<String, FloatArray> = emptyMap(),
): Brush? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return null
    return createAgslShaderBrushApi33(agslSource, floatUniforms)
}

@RequiresApi(Build.VERSION_CODES.TIRAMISU)
private fun createAgslShaderBrushApi33(
    agslSource: String,
    floatUniforms: Map<String, FloatArray>,
): Brush? = runCatching {
    val shader = RuntimeShader(agslSource)
    for ((name, values) in floatUniforms) {
        when (values.size) {
            1 -> shader.setFloatUniform(name, values[0])
            2 -> shader.setFloatUniform(name, values[0], values[1])
            3 -> shader.setFloatUniform(name, values[0], values[1], values[2])
            4 -> shader.setFloatUniform(name, values[0], values[1], values[2], values[3])
            else -> if (values.isNotEmpty()) shader.setFloatUniform(name, values)
        }
    }
    ShaderBrush(shader)
}.getOrNull()

/**
 * Builds a Compose [Brush] for the frosted-glass specular shader on API 33+,
 * returning `null` on API < 33 or on invalid dimensions / shader failure.
 */
internal fun createAgslGlassRimBrushOrNull(
    widthPx: Float,
    heightPx: Float,
    isDark: Boolean,
    agslSource: String = FROSTED_GLASS_AGSL_SOURCE,
): Brush? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || widthPx <= 0f || heightPx <= 0f) return null
    val stops = frostedGlassRimStops(isDark)
    val top = stops.first().second
    val bottom = stops.last().second
    return createAgslShaderBrushApi33(
        agslSource = agslSource,
        floatUniforms = mapOf(
            "resolution" to floatArrayOf(widthPx, heightPx),
            "topColor" to floatArrayOf(top.red, top.green, top.blue, top.alpha),
            "bottomColor" to floatArrayOf(bottom.red, bottom.green, bottom.blue, bottom.alpha),
        ),
    )
}

/**
 * Draws a frosted-glass rim using the API 33+ AGSL [RuntimeShader] when
 * available, automatically falling back to [drawFrostedGlassRim] on older
 * platform versions or software renderers.
 */
fun CacheDrawScope.drawAgslGlassSheen(
    cornerRadius: Dp,
    isDark: Boolean,
    strokeWidth: Dp = 1.dp,
    inset: Dp = 0.dp,
): DrawResult {
    val strokePx = strokeWidth.toPx()
    val insetPx = inset.toPx() + strokePx / 2f
    val rectWidth = (size.width - insetPx * 2f).coerceAtLeast(0f)
    val rectHeight = (size.height - insetPx * 2f).coerceAtLeast(0f)
    if (strokePx <= 0f || rectWidth <= 0f || rectHeight <= 0f) {
        return onDrawWithContent { drawContent() }
    }
    val agslBrush = createAgslGlassRimBrushOrNull(size.width, size.height, isDark)
        ?: return drawFrostedGlassRim(cornerRadius, isDark, strokeWidth, inset)
    val maxRadius = minOf(rectWidth, rectHeight) / 2f
    val radiusPx = (cornerRadius.toPx() - insetPx).coerceIn(0f, maxRadius)
    val stroke = Stroke(width = strokePx)
    val topLeft = Offset(insetPx, insetPx)
    val rectSize = Size(rectWidth, rectHeight)
    val corner = CornerRadius(radiusPx, radiusPx)
    return onDrawWithContent {
        drawContent()
        drawRoundRect(
            brush = agslBrush,
            topLeft = topLeft,
            size = rectSize,
            cornerRadius = corner,
            style = stroke,
        )
    }
}
