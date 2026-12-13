package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.ChatConnectionCard
import app.hapi.companion.feature.chat.ChatConnectionKind
import app.hapi.companion.feature.chat.ChatConnectionNotice
import app.hapi.companion.feature.chat.ChatHeader
import app.hapi.companion.feature.chat.ChatHeaderUi
import app.hapi.companion.feature.chat.ChatTitleStatus
import app.hapi.companion.feature.chat.HeaderSecondary
import app.hapi.companion.feature.chat.JumpToLatestButton
import app.hapi.companion.ui.components.LocalReducedMotion
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ChatStatusChromeSpecimenTest {
    @get:Rule val compose = createComposeRule()

    @Test fun reconnectingLight() = capture(SpecimenTheme.Light, true)
    @Test fun reconnectingDark() = capture(SpecimenTheme.Dark, true)
    @Test fun workingLight() = capture(SpecimenTheme.Light, false)
    @Test fun workingDark() = capture(SpecimenTheme.Dark, false)

    private fun capture(theme: SpecimenTheme, reconnecting: Boolean) {
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                CompositionLocalProvider(LocalReducedMotion provides true) {
                    Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                        Box {
                            Column {
                                ChatHeader(
                                    header = ChatHeaderUi(
                                        title = "Android conversation",
                                        agentLabel = "Claude Code",
                                        flavor = "claude",
                                        secondary = HeaderSecondary(HeaderSecondary.Kind.MODEL, "Sonnet"),
                                        active = true,
                                        thinking = !reconnecting,
                                    ),
                                    reconnecting = reconnecting,
                                    sessionStatus = if (reconnecting) ChatTitleStatus.RECONNECTING else ChatTitleStatus.WORKING,
                                    onBack = {}, onRetry = {}, actions = {},
                                )
                                if (reconnecting) ChatConnectionCard(ChatConnectionNotice(ChatConnectionKind.SERVER)) {}
                                Text("Earlier messages stay readable here.", Modifier.padding(16.dp))
                            }
                            JumpToLatestButton(jumping = false, unseenCount = 3, onClick = {},
                                modifier = Modifier.align(Alignment.BottomEnd).padding(16.dp))
                        }
                    }
                }
            }
        }
        compose.captureSpecimen(if (reconnecting) "chat-chrome-reconnecting" else "chat-chrome-working", theme)
    }
}
