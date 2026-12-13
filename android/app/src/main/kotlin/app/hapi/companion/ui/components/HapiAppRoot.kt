package app.hapi.companion.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier

/**
 * What the pages of the app are composed in, under [MaterialTheme].
 *
 * The window is edge-to-edge (`enableEdgeToEdge()` in `MainActivity`): every
 * page paints its own background all the way behind the top status bar and
 * top camera cutout (e.g. `#0D1117`/`#161B22` on Terminal, `#F6F7F8` Berry
 * Design canvas on Settings/About/Bot Ledger) and pads its own top bar past
 * both status bar and top display cutout. Keeping only **horizontal** cutout
 * padding here protects landscape left/right camera notches without ever
 * painting an opaque white strip over the top status bar on portrait phones.
 */
@Composable
fun HapiAppRoot(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    Box(
        modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .windowInsetsPadding(WindowInsets.displayCutout.only(WindowInsetsSides.Horizontal)),
    ) {
        content()
    }
}
