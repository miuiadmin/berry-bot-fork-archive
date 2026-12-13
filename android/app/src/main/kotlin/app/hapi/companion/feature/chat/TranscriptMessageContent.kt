package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.feature.chat.blocks.HistoryActionsRow
import app.hapi.companion.feature.chat.blocks.UserTextBlockView
import app.hapi.companion.feature.chat.blocks.isSystemNote
import app.hapi.companion.feature.chat.blocks.rememberUserTextPresentation
import app.hapi.companion.feature.chat.share.ShareTurnSelection
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.chat.AgentReasoningBlock
import app.hapi.protocol.chat.ChatBlock
import app.hapi.protocol.chat.CliOutputBlock
import app.hapi.protocol.chat.CodexReviewBlock
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import app.hapi.protocol.chat.threadKey
import app.hapi.protocol.chat.visibleBlockRole

/** A stock transcript row, shared by the lazy transcript and complex native-list slots. */
@Composable
internal fun TranscriptMessageContent(
    block: VisibleChatBlock,
    toolOnly: Boolean = false,
    basePath: String? = null,
    processSteps: Int? = null,
    header: ChatHeaderUi? = null,
    footer: ResponseFooter? = null,
    target: TranscriptCardTarget? = null,
    onShareTurn: ((VisibleChatBlock) -> Unit)? = null,
    onShowMessageInfo: ((VisibleChatBlock) -> Unit)? = null,
    onBranchMessage: ((localId: String?, messageId: String?) -> Unit)? = null,
) {
    // History actions ride under EVERY top-level row, not
    // just text blocks: the latest completed boundary can
    // head an assistant run with a tool group, reasoning,
    // generated image, codex review, or cli output (web
    // renders MessageActions on every message regardless
    // of block kind). Sidechain children (ChatHost) never
    // pass through here.
    val historyRole = visibleBlockRole(block)
    // web: an assistant message's root is inset 4px
    // (`px-1`) unless it is nothing but tool parts
    // (`py-1` then); the user's own bubble runs out to the
    // 12px margin; a system event's line is centred anyway.
    val inset = Modifier.padding(horizontal = 4.dp)
    val insetRoot = historyRole == "assistant" && !toolOnly
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .then(if (insetRoot) inset else Modifier),
        horizontalAlignment =
            if (historyRole == "user") Alignment.End else Alignment.Start,
    ) {
        val userBlock = block as? UserTextBlock
        val userPresentation = userBlock?.let {
            rememberUserTextPresentation(
                it, header?.translateInput == true, header?.hasConversationBranch == true,
            )
        }
        if (userBlock != null && userPresentation != null) {
            UserTextBlockView(
                userBlock,
                userPresentation,
                bubbleModifier = target?.modifier ?: Modifier,
                externalFailedFooter = true,
            )
        } else {
            ChatBlockCard(
                block = block,
                basePath = basePath,
                // A tool part's own padding (`py-1`).
                modifier = if (block.isToolPart()) Modifier.padding(vertical = 4.dp) else Modifier,
                processSteps = processSteps,
                target = target,
            )
        }
        // One row under the message (web `MessageActions`):
        // copy, the history actions, share-a-turn, details
        // and the time — a user message's in reverse.
        // Only user-role rows consume the local id
        // (fork-at-message / rewind native points);
        // assistant gating keys off the block key alone.
        val localId = when (block) {
            is UserTextBlock -> block.localId
            is CliOutputBlock -> block.localId
            else -> null
        }
        val blockKey = block.threadKey
        val interactions = LocalChatInteractions.current
        val historyGate = interactions?.historyGate
        val isFailedUser = userBlock != null && userBlock.status == "failed"
        if (isFailedUser && userBlock != null) {
            FailedUserMessageFooter(userBlock, interactions)
            return@Column
        }
        val hasHistory = historyGate != null &&
            !messageHistoryActions(historyRole, localId, blockKey, historyGate).isEmpty
        // Stack share-turn: an anchored turn can be shared
        // as an image from its closing row.
        val shareable = remember(block) {
            ShareTurnSelection.canAnchorShareTurn(block)
        }
        val userText = when (block) {
            is UserTextBlock -> userPresentation?.text
            is CliOutputBlock -> block.text.takeIf { block.source == "user" }
            else -> null
        }
        val isUserRow = historyRole == "user"
        // Web `UserMessage.tsx`: the hub's own notices are a centred line with
        // no actions at all — nothing to copy, fork, branch or share.
        val systemNote = (block as? UserTextBlock)?.isSystemNote() == true
        // web `MessageTimestamp`: the message's own time, for a user message too.
        // A user's command output is a message with a time too (web `MessageActions align="end"`).
        val userTime = when (block) {
            is UserTextBlock -> block.invokedAt ?: block.createdAt
            is CliOutputBlock -> block.invokedAt ?: block.createdAt
            else -> null
        }?.takeIf { isUserRow }
        // The web draws one action row per assistant message, under its
        // last part ([buildResponseFooters]); a text part that is followed
        // by a tool or more text in the same run gets none, share button
        // included. A user message always has its own. The footer's copy is
        // gated by its parts alone and joined only by the click that
        // copies them, never per streaming revision.
        val showsRow = showsMessageActionsRow(
            isUserRow = isUserRow,
            systemNote = systemNote,
            shareable = shareable && onShareTurn != null,
            hasHistory = hasHistory,
            hasText = userText != null,
            hasTime = userTime != null,
            hasFooter = footer != null,
        )
        if (showsRow) {
            val messageAnchorId = blockKey.takeIf { it.isNotBlank() && localId == null }
            val branchAction = if (
                onBranchMessage != null && canBranchAtMessage(
                    role = historyRole,
                    localId = localId,
                    messageAnchorId = messageAnchorId,
                    invokedAt = (block as? ChatBlock)?.invokedAt,
                    gate = historyGate,
                )
            ) {
                { onBranchMessage(localId, messageAnchorId) }
            } else {
                null
            }
            val settledPromptText = userText?.takeIf { isUserRow && !systemNote && it.isNotBlank() && userBlock?.status != "sending" }
            val editAction = settledPromptText?.let { text ->
                interactions?.editSentMessage?.let { fn -> { fn(text) } }
            }
            val resendAction = settledPromptText?.let { text ->
                interactions?.resendUserMessage?.let { fn -> { fn(text) } }
            }
            val deleteTargetId = (block as? ChatBlock)?.let { raw ->
                val rawId = raw.id.substringBefore(':')
                rawId.takeIf {
                    it.isNotBlank() &&
                        it != localId &&
                        (raw.invokedAt != null || !isUserRow)
                }
            }
            val deleteAction = if (
                !systemNote &&
                deleteTargetId != null &&
                interactions?.canDeleteMessages == true &&
                interactions.requestDeleteMessage != null
            ) {
                { interactions.requestDeleteMessage.invoke(deleteTargetId) }
            } else {
                null
            }
            MessageActionsRow(
                alignEnd = isUserRow,
                copyText = userText,
                footer = footer,
                history = { HistoryActionsRow(role = historyRole, localId = localId, blockKey = blockKey) },
                branch = branchAction,
                share = onShareTurn?.takeIf { shareable }?.let { share -> { share(block) } },
                edit = editAction,
                resend = resendAction,
                delete = deleteAction,
                info = footer?.detailsBlock?.let { details -> onShowMessageInfo?.let { show -> { show(details) } } },
                timestamp = (footer?.timestamp ?: userTime)?.let { rememberMessageTimestamp(it) },
                afterEndMargin = endMarginOf(block),
            )
        }
    }
}

/**
 * Failure reason + quick Edit/Dismiss rendered inline on the footer line underneath
 * a failed user bubble (the red iMessage '!' retry button sits to the left of the bubble).
 */
@Composable
private fun FailedUserMessageFooter(
    block: UserTextBlock,
    interactions: ChatInteractions?,
) {
    val localId = block.localId
    val awaitingCancel = localId != null &&
        localId in interactions?.sendAwaitingCancel?.collectAsState()?.value.orEmpty()
    val failures = interactions?.sendFailures?.collectAsState()?.value.orEmpty()
    val resumeFailure = localId?.let { interactions?.sendResumeFailures?.collectAsState()?.value?.get(it) }
    val awaitingWords = stringResource(R.string.send_awaiting_cancel)
    val resumeWords = resumeFailure?.let { stringResource(it.message) }
    val reason = when {
        awaitingCancel -> awaitingWords
        !resumeWords.isNullOrBlank() -> resumeWords
        localId != null && !failures[localId].isNullOrBlank() -> failures[localId]!!
        else -> stringResource(R.string.send_status_failed)
    }
    val canEdit = localId != null && block.attachments.isNullOrEmpty() && !awaitingCancel
    Row(
        modifier = Modifier
            .padding(top = 4.dp)
            .testTag("chat-response-actions"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = reason,
            style = sendLineStyle,
            color = HapiPalette.red500,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .weight(1f, fill = false)
                .testTag("chat-failed-reason"),
        )
        if (interactions != null && localId != null) {
            MessageActionButton(
                onClick = { interactions.editFailedMessage(localId) },
                tag = "pending-row-edit",
                description = stringResource(R.string.pending_action_edit),
                enabled = canEdit,
            ) {
                Icon(
                    HapiIcons.QueueEdit,
                    contentDescription = null,
                    tint = MaterialTheme.hapiTokens.hint,
                    modifier = Modifier.size(14.dp),
                )
            }
            MessageActionButton(
                onClick = { interactions.dropFailedMessage(localId) },
                tag = "pending-row-cancel",
                description = stringResource(R.string.send_action_dismiss_failed),
            ) {
                Icon(
                    HapiIcons.QueueCross,
                    contentDescription = null,
                    tint = HapiPalette.red500,
                    modifier = Modifier.size(14.dp),
                )
            }
        }
    }
}

/** The margin the web gives a block at its end, which the action row's `mt-1` folds into. */
private fun endMarginOf(block: VisibleChatBlock): Dp = when (block) {
    // `aui-reasoning-group my-3`
    is AgentReasoningBlock -> 12.dp
    // `CodexReviewCard`: `my-1`
    is CodexReviewBlock -> 4.dp
    else -> 0.dp
}
