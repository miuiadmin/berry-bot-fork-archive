package app.hapi.companion

import android.os.SystemClock
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.navigation.NavBackStackEntry
import androidx.navigation.NavHostController
import app.hapi.companion.di.HubGraph
import app.hapi.companion.feature.sessions.ChatOpenTarget
import app.hapi.companion.feature.sessions.LocalSessionActionFailures
import app.hapi.companion.feature.sessions.SessionActionFailureDialog
import app.hapi.companion.feature.sessions.SessionActionFailures
import app.hapi.companion.feature.sessions.SessionListViewModel
import app.hapi.companion.feature.toasts.HubNoticeEvent
import app.hapi.companion.feature.toasts.HubToasts
import app.hapi.companion.feature.toasts.incomingToast
import app.hapi.companion.feature.toasts.incomingToastStrings
import app.hapi.companion.ui.components.HapiToastHost
import app.hapi.companion.ui.components.HapiToastGlyph
import app.hapi.companion.ui.components.HapiToastHostState
import app.hapi.companion.ui.components.HapiToastOverflowSource
import app.hapi.companion.ui.components.HapiToastPriority
import app.hapi.companion.ui.components.HapiToastWords
import app.hapi.companion.ui.components.LocalHapiToasts
import app.hapi.protocol.wire.SessionSummary
import kotlinx.coroutines.flow.Flow

/** Mount one notification host over the pages, alongside the session-action failure dialog. */
@Composable
internal fun AppToasts(
    navController: NavHostController,
    hubGraph: HubGraph?,
    failures: SessionActionFailures = remember { SessionActionFailures() },
    isActiveHub: (HubGraph) -> Boolean = { true },
    onOpenCurrentChat: (HubGraph, String, ChatOpenTarget?, Boolean) -> Unit = { _, _, _, _ -> },
    onOpenSessions: (HubGraph) -> Unit = {},
    content: @Composable () -> Unit,
) {
    val toasts = remember { HapiToastHostState() }
    DisposableEffect(toasts) { onDispose { toasts.dismissAll() } }
    if (hubGraph != null) key(hubGraph) {
        CollectHubToasts(
            navController, hubGraph.hubUrl, hubGraph.foregroundNotices, toasts,
            canShow = { hubGraph.lifecycleForeground.value && isActiveHub(hubGraph) },
            sessionName = { id -> SessionListViewModel.sessionTitle(hubGraph.noticeSessionSummary(id) ?: SessionSummary(id)) },
            resolveRequest = hubGraph::resolveNoticeRequest,
            onOpenCurrentChat = { sessionId, target, review -> onOpenCurrentChat(hubGraph, sessionId, target, review) },
            onOpenSessions = { onOpenSessions(hubGraph) },
        )
    }
    CompositionLocalProvider(LocalHapiToasts provides toasts, LocalSessionActionFailures provides failures) {
        Box(Modifier.fillMaxSize()) {
            content()
            HapiToastHost(toasts, Modifier.align(Alignment.TopCenter))
            failures.current?.let { failure ->
                SessionActionFailureDialog(failure, onClose = { failures.dismiss(failure) })
            }
        }
    }
}

@Composable
internal fun CollectHubToasts(
    navController: NavHostController,
    hubUrl: String,
    events: Flow<HubNoticeEvent>,
    toasts: HapiToastHostState,
    canShow: () -> Boolean = { true },
    sessionName: (String) -> String = { it.take(8) },
    resolveRequest: (HubToasts.Destination) -> String? = { it.exactRequestId },
    onOpenCurrentChat: (String, ChatOpenTarget?, Boolean) -> Unit = { _, _, _ -> },
    onOpenSessions: () -> Unit = {},
) {
    val words by rememberUpdatedState(incomingToastStrings())
    val canOpen by rememberUpdatedState(canShow)
    val name by rememberUpdatedState(sessionName)
    val request by rememberUpdatedState(resolveRequest)
    val openCurrentChat by rememberUpdatedState(onOpenCurrentChat)
    val openSessions by rememberUpdatedState(onOpenSessions)
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(events, hubUrl, toasts) {
        onDispose { toasts.dismissHubNotices() }
    }
    LaunchedEffect(navController, hubUrl, toasts) {
        // Also discard a queued routine notice if the user opens its chat first.
        navController.currentBackStackEntryFlow.collect { entry ->
            entry.toastChatId(hubUrl)?.let { sessionId ->
                val key = HubToasts.readyKey(sessionId)
                toasts.dismissMatching(deferWhileTouching = true) { it == key }
            }
        }
    }
    LaunchedEffect(events, navController, hubUrl, toasts, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            val policy = HubToasts.Policy()
            try {
                events.collect { event ->
                    if (!canOpen()) return@collect
                    val currentChat = navController.currentBackStackEntry?.toastChatId(hubUrl)
                    val now = SystemClock.uptimeMillis()
                    val notification = when (event) {
                        is HubNoticeEvent.Toast -> policy.accept(event.event, currentChat, now, hubUrl, request)
                        is HubNoticeEvent.Reply -> policy.acceptReply(event, currentChat, now)
                    } ?: return@collect
                    val (title, body) = when (event) {
                        is HubNoticeEvent.Toast -> incomingToast(event.event.data.title, event.event.data.body, words)
                        is HubNoticeEvent.Reply -> String.format(words.replyTitle, name(event.sessionId)) to event.preview
                    }
                    val open: (() -> Unit)? = notification.destination?.let { destination ->
                        open@{
                            if (!lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) || !canOpen()) return@open
                            val requestId = destination.exactRequestId ?: request(destination)
                            val target = requestId?.let { ChatOpenTarget(pendingRequestId = it) }
                            val review = target == null && (destination.requestKind != null || notification.kind == HubToasts.Kind.ScheduledNotSent)
                            if (navController.currentBackStackEntry?.toastChatId(hubUrl) == destination.sessionId) {
                                if (target != null || review) openCurrentChat(destination.sessionId, target, review)
                            } else {
                                navController.navigateHubChat(hubUrl, destination.sessionId, target)
                            }
                        }
                    } ?: if (notification.kind.actionable) {
                        { if (lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) && canOpen()) openSessions() }
                    } else null
                    toasts.show(
                        HapiToastWords(
                            title = title,
                            body = body,
                            key = notification.key,
                            priority = when {
                                notification.kind.actionable -> HapiToastPriority.Actionable
                                notification.kind == HubToasts.Kind.Ready || notification.kind == HubToasts.Kind.Reply -> HapiToastPriority.Routine
                                else -> HapiToastPriority.Normal
                            },
                            onOpen = open,
                            dismissOnTap = false,
                            glyph = when {
                                notification.kind == HubToasts.Kind.TaskCompleted -> HapiToastGlyph.Completed
                                notification.kind.actionable -> HapiToastGlyph.Attention
                                notification.sessionId != null -> HapiToastGlyph.Message
                                else -> null
                            },
                            overflowSource = if (!notification.kind.actionable) null else {
                                HapiToastOverflowSource("${HubToasts.KeyPrefix}overflow") {
                                    if (lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) && canOpen()) openSessions()
                                }
                            },
                        ),
                    )
                }
            } finally {
                toasts.dismissHubNotices()
            }
        }
    }
}

private fun HapiToastHostState.dismissHubNotices() = dismissMatching { it.startsWith(HubToasts.KeyPrefix) }

internal fun NavBackStackEntry.toastChatId(hubUrl: String): String? =
    if (destination.route == Routes.CHAT && isChatFromHub(hubUrl)) arguments?.getString("sessionId") else null
