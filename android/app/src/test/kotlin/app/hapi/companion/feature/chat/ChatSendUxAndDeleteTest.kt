package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.UserTextBlock
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * UI regressions for iMessage/Telegram-style send UX & message actions:
 * - Failed user prompt: red '!' retry button to the LEFT of the bubble + inline red failure reason on the footer row.
 * - Settled user prompt: Edit, Resend, and Delete buttons on the footer row.
 * - Settled assistant reply: Delete button on the footer row + DeleteMessageConfirmDialog copy for turn/tool_pair/single.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ChatSendUxAndDeleteTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `failed user bubble puts red retry button on the left and failure reason on footer row`() {
        var retried: String? = null
        var edited: String? = null
        var dismissed: String? = null
        val interactions = ChatInteractions(
            flavor = "dsh",
            permissionOverrides = emptyMap(),
            resolvePermission = { _, _ -> },
            retryFailedMessage = { retried = it },
            editFailedMessage = { edited = it },
            dropFailedMessage = { dismissed = it },
            sendFailures = MutableStateFlow(mapOf("loc-1" to "Network timed out")),
        )
        val block = UserTextBlock(
            id = "loc-1",
            localId = "loc-1",
            createdAt = 100L,
            invokedAt = null,
            text = "Hello world",
            attachments = null,
            status = "failed",
            originalText = null,
            meta = null,
        )
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(Modifier.fillMaxWidth()) {
                    CompositionLocalProvider(LocalChatInteractions provides interactions) {
                        TranscriptMessageContent(block = block)
                    }
                }
            }
        }
        compose.waitForIdle()

        val retryBounds = compose.onNodeWithTag("chat-failed-retry", useUnmergedTree = true)
            .assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        val bubbleBounds = compose.onNodeWithTag("chat-user-bubble", useUnmergedTree = true)
            .assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        val reasonBounds = compose.onNodeWithTag("chat-failed-reason", useUnmergedTree = true)
            .assertIsDisplayed().fetchSemanticsNode().boundsInRoot

        assertTrue(retryBounds.right <= bubbleBounds.left + 1f, "Red '!' retry button must sit to the left of the bubble")
        assertTrue(reasonBounds.top >= bubbleBounds.bottom - 1f, "Failure reason must render on the footer row below the bubble")
        compose.onNodeWithText("Network timed out", useUnmergedTree = true).assertIsDisplayed()

        compose.onNodeWithTag("chat-failed-retry", useUnmergedTree = true).performClick()
        compose.onNodeWithTag("pending-row-edit", useUnmergedTree = true).performClick()
        compose.onNodeWithTag("pending-row-cancel", useUnmergedTree = true).performClick()
        assertEquals("loc-1", retried)
        assertEquals("loc-1", edited)
        assertEquals("loc-1", dismissed)
    }

    @Test
    fun `settled user and assistant rows expose edit, resend and delete actions`() {
        var editedText: String? = null
        var resentText: String? = null
        val deletedIds = mutableListOf<String>()
        val interactions = ChatInteractions(
            flavor = "claude",
            permissionOverrides = emptyMap(),
            resolvePermission = { _, _ -> },
            retryFailedMessage = {},
            canDeleteMessages = true,
            editSentMessage = { editedText = it },
            resendUserMessage = { resentText = it },
            requestDeleteMessage = { deletedIds += it },
        )
        val userBlock = UserTextBlock(
            id = "srv-user-1",
            localId = "loc-u1",
            createdAt = 100L,
            invokedAt = 100L,
            text = "Fix the animation",
            attachments = null,
            status = null,
            originalText = null,
            meta = null,
        )
        val agentBlock = AgentTextBlock(
            id = "srv-agent-1:0",
            localId = null,
            createdAt = 200L,
            invokedAt = 200L,
            text = "Done!",
            meta = null,
        )
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(Modifier.fillMaxWidth()) {
                    CompositionLocalProvider(LocalChatInteractions provides interactions) {
                        androidx.compose.foundation.layout.Column {
                            TranscriptMessageContent(block = userBlock)
                            TranscriptMessageContent(
                                block = agentBlock,
                                footer = ResponseFooter(copyText = "Done!", detailsBlock = agentBlock, timestamp = 200L),
                            )
                        }
                    }
                }
            }
        }
        compose.waitForIdle()

        compose.onNodeWithTag("chat-message-edit", useUnmergedTree = true).assertIsDisplayed().performClick()
        compose.onNodeWithTag("chat-message-resend", useUnmergedTree = true).assertIsDisplayed().performClick()
        val deletes = compose.onAllNodes(androidx.compose.ui.test.hasTestTag("chat-message-delete"), useUnmergedTree = true)
        deletes[0].performClick()
        deletes[1].performClick()

        assertEquals("Fix the animation", editedText)
        assertEquals("Fix the animation", resentText)
        assertEquals(listOf("srv-user-1", "srv-agent-1"), deletedIds)
    }

    @Test
    fun `delete confirmation dialog renders turn expansion warning and invokes confirm`() {
        var confirmed = false
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                DeleteMessageConfirmDialog(
                    state = PendingDeleteMessage(
                        messageId = "m-1",
                        deletedCount = 3,
                        expandedReason = "turn_root",
                        expectedEpoch = 4L,
                    ),
                    onConfirm = { confirmed = true },
                    onDismiss = {},
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("3 messages total", substring = true).assertIsDisplayed()
        compose.onNodeWithTag("chat-delete-confirm-button").performClick()
        assertTrue(confirmed)
    }
}
