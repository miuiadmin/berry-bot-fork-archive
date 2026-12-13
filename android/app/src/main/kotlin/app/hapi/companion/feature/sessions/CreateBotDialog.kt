package app.hapi.companion.feature.sessions

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiChoiceDialog
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.HapiDialogError
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.HapiMenuHeading
import app.hapi.companion.ui.components.HapiMenuItem
import app.hapi.companion.ui.components.HapiTextField
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.components.rememberReducedMotion
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.data.api.ApiError
import app.hapi.protocol.catalog.AgentFlavor
import app.hapi.protocol.catalog.Flavors
import app.hapi.protocol.catalog.PermissionMode
import app.hapi.protocol.catalog.PermissionModes
import app.hapi.protocol.wire.AgentAvailabilityEntry
import app.hapi.protocol.wire.AgentAvailabilityResponse
import app.hapi.protocol.wire.BOT_AGENT_FLAVORS
import app.hapi.protocol.wire.BOT_NAME_MAX_LENGTH
import app.hapi.protocol.wire.BOT_PURPOSE_MAX_LENGTH
import app.hapi.protocol.wire.BotSummary
import app.hapi.protocol.wire.BuildCreateBotResult
import app.hapi.protocol.wire.CreateBotDraft
import app.hapi.protocol.wire.CreateBotDraftError
import app.hapi.protocol.wire.CreateBotRequest
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.buildCreateBotRequest
import app.hapi.protocol.wire.previewBotHomeDir
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.launch

private sealed interface BotAgentAvailabilityUi {
    data object Waiting : BotAgentAvailabilityUi
    data object Loading : BotAgentAvailabilityUi
    data class Ready(val agents: List<AgentAvailabilityEntry>) : BotAgentAvailabilityUi
    data object None : BotAgentAvailabilityUi
    data object UpgradeRequired : BotAgentAvailabilityUi
    data object Failed : BotAgentAvailabilityUi
}

fun availableBotAgents(entries: List<AgentAvailabilityEntry>): List<AgentAvailabilityEntry> {
    val byId = entries.associateBy { it.agent }
    return BOT_AGENT_FLAVORS.mapNotNull { id ->
        byId[id]?.takeIf { it.available }
    }
}

private fun botMachineLabel(machine: Machine): String =
    machine.metadata?.displayName?.takeIf { it.isNotBlank() }
        ?: machine.metadata?.host?.takeIf { it.isNotBlank() }
        ?: machine.id.take(8)

private fun botFlavorLabel(agentId: String): String =
    Flavors.label(agentId)

private fun permissionModesForBotAgent(agentId: String?): List<PermissionMode> =
    when (AgentFlavor.from(agentId)) {
        AgentFlavor.Claude -> PermissionModes.CLAUDE
        else -> emptyList()
    }

@Composable
fun CreateBotDialog(
    machines: List<Machine>,
    checkAgentAvailability: suspend (String) -> AgentAvailabilityResponse,
    onCreateBot: suspend (CreateBotRequest) -> BotSummary,
    onCreated: (BotSummary) -> Unit,
    onDismiss: () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val scope = rememberCoroutineScope()
    val reducedMotion = rememberReducedMotion()

    var name by rememberSaveable { mutableStateOf("") }
    var purpose by remember { mutableStateOf("") }
    var machineId by rememberSaveable { mutableStateOf<String?>(null) }
    var agent by rememberSaveable { mutableStateOf<String?>(null) }
    var permissionMode by rememberSaveable { mutableStateOf<String?>(null) }
    var homeDir by rememberSaveable { mutableStateOf("") }
    var showAdvanced by rememberSaveable { mutableStateOf(false) }

    var busy by remember { mutableStateOf(false) }
    var errorMessage by rememberSaveable { mutableStateOf<String?>(null) }
    var errorRes by rememberSaveable { mutableStateOf<CreateBotDraftError?>(null) }
    var agentError by rememberSaveable { mutableStateOf(false) }
    var agentState by remember { mutableStateOf<BotAgentAvailabilityUi>(BotAgentAvailabilityUi.Waiting) }
    var availabilityRefreshTick by remember { mutableIntStateOf(0) }

    var machineDialogOpen by remember { mutableStateOf(false) }
    var agentDialogOpen by remember { mutableStateOf(false) }
    var permDialogOpen by remember { mutableStateOf(false) }

    val draft = CreateBotDraft(
        name = name,
        purpose = purpose,
        machineId = machineId,
        agent = agent,
        permissionMode = permissionMode,
        homeDir = homeDir,
    )

    val onlineMachines = remember(machines) { machines.filter { it.active } }
    val selectedMachine = remember(machines, machineId) {
        machineId?.let { id -> machines.firstOrNull { it.id == id } }
    }
    val machineUnavailable = machineId != null && (selectedMachine == null || !selectedMachine.active)
    val machineOptions = remember(onlineMachines, selectedMachine, machineUnavailable) {
        if (machineUnavailable && selectedMachine != null) onlineMachines + selectedMachine else onlineMachines
    }

    LaunchedEffect(onlineMachines, machineId) {
        if (onlineMachines.isNotEmpty() && (machineId == null || selectedMachine == null)) {
            machineId = onlineMachines.first().id
            agent = null
            permissionMode = null
        }
    }

    LaunchedEffect(machineId, machineUnavailable, availabilityRefreshTick) {
        val mid = machineId
        if (mid == null || machineUnavailable) {
            agentState = BotAgentAvailabilityUi.Waiting
            return@LaunchedEffect
        }
        agentState = BotAgentAvailabilityUi.Loading
        try {
            val res = checkAgentAvailability(mid)
            val available = availableBotAgents(res.agents)
            if (available.isEmpty()) {
                agentState = BotAgentAvailabilityUi.None
            } else {
                agentState = BotAgentAvailabilityUi.Ready(available)
                if (agent == null || available.none { it.agent == agent }) {
                    agent = available.first().agent
                    permissionMode = null
                }
            }
        } catch (c: CancellationException) {
            throw c
        } catch (e: Exception) {
            agentState = if (e is ApiError && e.code == "runner_upgrade_required") {
                BotAgentAvailabilityUi.UpgradeRequired
            } else {
                BotAgentAvailabilityUi.Failed
            }
        }
    }

    val homePreview = remember(name) { previewBotHomeDir(name) }
    val permissionModes = remember(agent) { permissionModesForBotAgent(agent) }
    val resolvedError = errorMessage ?: when {
        agentError -> stringResource(R.string.bots_create_error_agent)
        errorRes == CreateBotDraftError.NAME_REQUIRED -> stringResource(R.string.bots_create_error_name_required)
        errorRes == CreateBotDraftError.NAME_TOO_LONG -> pluralStringResource(R.plurals.bots_create_error_name_too_long, BOT_NAME_MAX_LENGTH, BOT_NAME_MAX_LENGTH)
        errorRes == CreateBotDraftError.NAME_CHARS -> stringResource(R.string.bots_create_error_name_chars)
        errorRes == CreateBotDraftError.NAME_SLUG -> stringResource(R.string.bots_create_error_name_slug)
        errorRes == CreateBotDraftError.PURPOSE_TOO_LONG -> pluralStringResource(R.plurals.bots_create_error_purpose_too_long, BOT_PURPOSE_MAX_LENGTH, BOT_PURPOSE_MAX_LENGTH)
        errorRes == CreateBotDraftError.MACHINE -> stringResource(R.string.bots_create_error_machine)
        errorRes == CreateBotDraftError.HOME_DIR -> stringResource(R.string.bots_create_error_home_dir)
        else -> null
    }
    val submitDisabled = busy || machineId == null || machineUnavailable || agentState !is BotAgentAvailabilityUi.Ready
    val createFailedFallback = stringResource(R.string.bots_create_failed)
    val errorColor = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600

    HapiAlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text(stringResource(R.string.bots_create_title)) },
        content = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    FieldLabelWithCount(
                        label = stringResource(R.string.bots_create_name),
                        count = name.length,
                        max = BOT_NAME_MAX_LENGTH,
                        countTag = "create-bot-name-count",
                    )
                    HapiTextField(
                        value = name,
                        onValueChange = {
                            errorMessage = null
                            errorRes = null
                            agentError = false
                            name = it
                        },
                        placeholder = stringResource(R.string.bots_create_name_placeholder),
                        label = stringResource(R.string.bots_create_name),
                        onDone = {},
                        onEscape = { if (!busy) onDismiss() },
                        enabled = !busy,
                        tag = "create-bot-name",
                    )
                }

                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    FieldLabelWithCount(
                        label = stringResource(R.string.bots_create_purpose),
                        count = purpose.length,
                        max = BOT_PURPOSE_MAX_LENGTH,
                        countTag = "create-bot-purpose-count",
                    )
                    MultilineBotTextField(
                        value = purpose,
                        onValueChange = {
                            errorMessage = null
                            errorRes = null
                            purpose = it
                        },
                        placeholder = stringResource(R.string.bots_create_purpose_placeholder),
                        label = stringResource(R.string.bots_create_purpose),
                        enabled = !busy,
                        onEscape = { if (!busy) onDismiss() },
                        tag = "create-bot-purpose",
                        minLines = 2,
                        maxLines = 5,
                    )
                }

                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    FieldLabel(stringResource(R.string.bots_create_machine))
                    if (machineOptions.isEmpty()) {
                        Text(
                            text = stringResource(R.string.bots_create_no_machine),
                            fontSize = 12.sp,
                            color = tokens.badgeWarningText,
                        )
                    } else {
                        val currentLabel = selectedMachine?.let { m ->
                            if (m.active) botMachineLabel(m) else stringResource(R.string.bots_create_machine_offline_opt, botMachineLabel(m))
                        } ?: stringResource(R.string.bots_create_error_machine)
                        PickerSurface(
                            label = currentLabel,
                            enabled = !busy,
                            onClick = { machineDialogOpen = true },
                            tag = "create-bot-machine",
                        )
                        if (machineUnavailable) {
                            Text(
                                text = stringResource(R.string.bots_create_machine_offline),
                                fontSize = 12.sp,
                                color = tokens.badgeWarningText,
                            )
                        }
                    }
                }

                when (val aState = agentState) {
                    BotAgentAvailabilityUi.Waiting -> Unit
                    BotAgentAvailabilityUi.Loading -> {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            FieldLabel(stringResource(R.string.bots_create_agent))
                            Text(stringResource(R.string.bots_create_agent_loading), fontSize = 12.sp, color = MaterialTheme.hapi.hint)
                        }
                    }
                    BotAgentAvailabilityUi.UpgradeRequired -> {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            FieldLabel(stringResource(R.string.bots_create_agent))
                            Text(
                                stringResource(R.string.new_session_error_runner_upgrade_required),
                                fontSize = 12.sp,
                                color = errorColor,
                            )
                        }
                    }
                    BotAgentAvailabilityUi.Failed -> {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            FieldLabel(stringResource(R.string.bots_create_agent))
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(
                                    stringResource(R.string.new_session_error_agent_availability),
                                    fontSize = 12.sp,
                                    color = errorColor,
                                    modifier = Modifier.weight(1f),
                                )
                                Box(
                                    modifier = Modifier
                                        .defaultMinSize(minWidth = 48.dp, minHeight = 48.dp)
                                        .clip(RoundedCornerShape(6.dp))
                                        .clickable(role = Role.Button) { availabilityRefreshTick++ }
                                        .padding(horizontal = 8.dp),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        stringResource(R.string.bots_ledger_retry),
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.Medium,
                                        color = tokens.link,
                                    )
                                }
                            }
                        }
                    }
                    BotAgentAvailabilityUi.None -> {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            FieldLabel(stringResource(R.string.bots_create_agent))
                            Text(
                                stringResource(R.string.bots_create_agent_unavailable, BOT_AGENT_FLAVORS.joinToString(", ") { botFlavorLabel(it) }),
                                fontSize = 12.sp,
                                color = errorColor,
                            )
                        }
                    }
                    is BotAgentAvailabilityUi.Ready -> {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            FieldLabel(stringResource(R.string.bots_create_agent))
                            if (aState.agents.size == 1 && BOT_AGENT_FLAVORS.size == 1) {
                                Text(
                                    stringResource(R.string.bots_create_agent_fixed, botFlavorLabel(aState.agents.first().agent)),
                                    fontSize = 12.sp,
                                    color = MaterialTheme.hapi.hint,
                                )
                            } else {
                                PickerSurface(
                                    label = agent?.let(::botFlavorLabel) ?: "",
                                    enabled = !busy,
                                    onClick = { agentDialogOpen = true },
                                    tag = "create-bot-agent",
                                )
                            }
                        }
                    }
                }

                if (permissionModes.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        FieldLabel(stringResource(R.string.bots_create_permission))
                        val selectedModeLabel = permissionMode?.let { wire ->
                            permissionModes.firstOrNull { it.wireId == wire }?.label ?: wire
                        } ?: stringResource(R.string.bots_create_permission_hub_default)
                        PickerSurface(
                            label = selectedModeLabel,
                            enabled = !busy,
                            onClick = { permDialogOpen = true },
                            tag = "create-bot-permission",
                        )
                        Text(
                            text = stringResource(R.string.bots_create_permission_desc),
                            fontSize = 12.sp,
                            color = MaterialTheme.hapi.hint,
                        )
                    }
                }

                val advancedChevronRotation by animateFloatAsState(
                    targetValue = if (showAdvanced) 90f else 0f,
                    animationSpec = if (reducedMotion) snap() else tween(durationMillis = 180),
                    label = "create-bot-advanced-chevron",
                )
                Row(
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .clip(RoundedCornerShape(6.dp))
                        .clickable(enabled = !busy, role = Role.Button) { showAdvanced = !showAdvanced }
                        .padding(horizontal = 4.dp)
                        .testTag("create-bot-advanced"),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(
                        imageVector = HapiIcons.Chevron,
                        contentDescription = null,
                        tint = tokens.link,
                        modifier = Modifier.size(14.dp).rotate(advancedChevronRotation),
                    )
                    Text(
                        text = stringResource(R.string.bots_create_advanced),
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        color = tokens.link,
                    )
                }

                AnimatedVisibility(
                    visible = showAdvanced,
                    enter = if (reducedMotion) EnterTransition.None else expandVertically(tween(180)) + fadeIn(tween(120)),
                    exit = if (reducedMotion) ExitTransition.None else shrinkVertically(tween(180)) + fadeOut(tween(120)),
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        FieldLabel(stringResource(R.string.bots_create_home_dir))
                        HapiTextField(
                            value = homeDir,
                            onValueChange = {
                                errorMessage = null
                                errorRes = null
                                homeDir = it
                            },
                            placeholder = homePreview ?: "",
                            label = stringResource(R.string.bots_create_home_dir),
                            onDone = {},
                            onEscape = { if (!busy) onDismiss() },
                            enabled = !busy,
                            tag = "create-bot-home-dir",
                        )
                        Text(
                            text = when {
                                homePreview != null -> stringResource(R.string.bots_create_home_dir_hint, homePreview)
                                name.trim().isNotEmpty() -> stringResource(R.string.bots_create_home_dir_no_slug)
                                else -> stringResource(R.string.bots_create_home_dir_pending)
                            },
                            fontSize = 12.sp,
                            color = MaterialTheme.hapi.hint,
                        )
                    }
                }

                if (resolvedError != null) {
                    Box(Modifier.fillMaxWidth().testTag("create-bot-error")) {
                        HapiDialogError(text = resolvedError)
                    }
                }
            }
        },
        confirmButton = {
            HapiDialogConfirmButton(
                label = stringResource(if (busy) R.string.bots_create_creating else R.string.bots_create_submit),
                variant = HapiButtonVariant.Filled,
                enabled = !submitDisabled,
                modifier = Modifier.testTag("create-bot-submit"),
                onClick = {
                    when (val built = buildCreateBotRequest(draft)) {
                        is BuildCreateBotResult.Err -> {
                            errorRes = built.error
                            errorMessage = null
                            agentError = false
                        }
                        is BuildCreateBotResult.Ok -> {
                            if (agentState !is BotAgentAvailabilityUi.Ready) {
                                agentError = true
                                errorRes = null
                                errorMessage = null
                                return@HapiDialogConfirmButton
                            }
                            busy = true
                            errorMessage = null
                            errorRes = null
                            agentError = false
                            scope.launch {
                                try {
                                    val created = onCreateBot(built.request)
                                    busy = false
                                    onCreated(created)
                                } catch (c: CancellationException) {
                                    throw c
                                } catch (e: Exception) {
                                    busy = false
                                    errorMessage = (e as? ApiError)?.message?.takeIf { it.isNotBlank() }
                                        ?: e.message?.takeIf { it.isNotBlank() }
                                        ?: createFailedFallback
                                }
                            }
                        }
                    }
                },
            )
        },
        dismissButton = {
            HapiDialogDismissButton(
                label = stringResource(R.string.home_cancel),
                enabled = !busy,
                onClick = onDismiss,
            )
        },
    )

    if (machineDialogOpen && machineOptions.isNotEmpty()) {
        HapiChoiceDialog(
            onDismissRequest = { machineDialogOpen = false },
            tag = "create-bot-machine-dialog",
        ) {
            HapiMenuHeading(stringResource(R.string.bots_create_machine))
            machineOptions.forEach { m ->
                val itemLabel = if (m.active) {
                    botMachineLabel(m)
                } else {
                    stringResource(R.string.bots_create_machine_offline_opt, botMachineLabel(m))
                }
                HapiMenuItem(
                    text = { Text(itemLabel, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                    checked = m.id == machineId,
                    onClick = {
                        machineDialogOpen = false
                        errorMessage = null
                        errorRes = null
                        agentError = false
                        machineId = m.id
                        agent = null
                        permissionMode = null
                    },
                )
            }
        }
    }

    val readyAgents = (agentState as? BotAgentAvailabilityUi.Ready)?.agents.orEmpty()
    if (agentDialogOpen && readyAgents.isNotEmpty()) {
        HapiChoiceDialog(
            onDismissRequest = { agentDialogOpen = false },
            tag = "create-bot-agent-dialog",
        ) {
            HapiMenuHeading(stringResource(R.string.bots_create_agent))
            readyAgents.forEach { entry ->
                HapiMenuItem(
                    text = { Text(botFlavorLabel(entry.agent), maxLines = 1, overflow = TextOverflow.Ellipsis) },
                    checked = entry.agent == agent,
                    onClick = {
                        agentDialogOpen = false
                        agent = entry.agent
                        permissionMode = null
                    },
                )
            }
        }
    }

    if (permDialogOpen && permissionModes.isNotEmpty()) {
        HapiChoiceDialog(
            onDismissRequest = { permDialogOpen = false },
            tag = "create-bot-permission-dialog",
        ) {
            HapiMenuHeading(stringResource(R.string.bots_create_permission))
            HapiMenuItem(
                text = { Text(stringResource(R.string.bots_create_permission_hub_default), maxLines = 1, overflow = TextOverflow.Ellipsis) },
                checked = permissionMode == null,
                onClick = {
                    permDialogOpen = false
                    permissionMode = null
                },
            )
            permissionModes.forEach { mode ->
                HapiMenuItem(
                    text = { Text(mode.label, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                    checked = permissionMode == mode.wireId,
                    onClick = {
                        permDialogOpen = false
                        permissionMode = mode.wireId
                    },
                )
            }
        }
    }
}

@Composable
private fun FieldLabel(text: String) {
    Text(
        text = text,
        fontSize = 12.sp,
        fontWeight = FontWeight.Medium,
        color = MaterialTheme.hapi.hint,
    )
}

@Composable
private fun FieldLabelWithCount(
    label: String,
    count: Int,
    max: Int,
    countTag: String,
) {
    val tokens = MaterialTheme.hapiTokens
    val overLimit = count > max
    val countColor = if (overLimit) {
        if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600
    } else {
        MaterialTheme.hapi.hint
    }
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            text = label,
            fontSize = 12.sp,
            fontWeight = FontWeight.Medium,
            color = MaterialTheme.hapi.hint,
            modifier = Modifier.weight(1f),
        )
        Text(
            text = stringResource(R.string.berry_bot_char_count, count, max),
            fontSize = 11.sp,
            fontWeight = if (overLimit) FontWeight.SemiBold else FontWeight.Normal,
            color = countColor,
            modifier = Modifier.testTag(countTag),
        )
    }
}

@Composable
internal fun MultilineBotTextField(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    label: String,
    enabled: Boolean,
    onEscape: () -> Unit,
    tag: String,
    minLines: Int = 3,
    maxLines: Int = 5,
) {
    val tokens = MaterialTheme.hapiTokens
    var focused by remember { mutableStateOf(false) }
    val shape = app.hapi.companion.ui.theme.BerrySurfaceSpec.ControlShape
    val hairline = if (focused) tokens.link else tokens.border
    val textStyle = MaterialTheme.typography.bodyLarge
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .semantics { contentDescription = label }
            .testTag(tag)
            .let { if (enabled) it else it.alpha(0.6f) }
            .border(1.dp, hairline, shape)
            .background(tokens.bg, shape)
            .onFocusChanged { focused = it.isFocused }
            .padding(horizontal = 12.dp, vertical = 10.dp),
    ) {
        BasicTextField(
            value = value,
            onValueChange = onValueChange,
            enabled = enabled,
            singleLine = false,
            minLines = minLines,
            maxLines = maxLines,
            textStyle = textStyle.copy(color = tokens.fg),
            cursorBrush = SolidColor(tokens.link),
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
            modifier = Modifier
                .fillMaxWidth()
                .testTag("$tag-input")
                .onPreviewKeyEvent { event ->
                    if (event.type == KeyEventType.KeyDown && event.key == Key.Escape) {
                        onEscape()
                        true
                    } else {
                        false
                    }
                },
            decorationBox = { inner ->
                Box(contentAlignment = Alignment.TopStart) {
                    if (value.isEmpty()) {
                        Text(text = placeholder, style = textStyle, color = MaterialTheme.hapi.hint)
                    }
                    inner()
                }
            },
        )
    }
}

@Composable
private fun PickerSurface(
    label: String,
    enabled: Boolean,
    onClick: () -> Unit,
    tag: String,
) {
    val tokens = MaterialTheme.hapiTokens
    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clip(app.hapi.companion.ui.theme.BerrySurfaceSpec.ControlShape)
            .clickable(enabled = enabled, role = Role.DropdownList, onClick = onClick)
            .testTag(tag),
        shape = app.hapi.companion.ui.theme.BerrySurfaceSpec.ControlShape,
        color = tokens.bg,
        border = BorderStroke(0.8.dp, tokens.border),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = label,
                fontSize = 14.sp,
                color = tokens.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Icon(
                imageVector = HapiIcons.ChevronDown,
                contentDescription = null,
                tint = MaterialTheme.hapi.hint,
                modifier = Modifier.size(16.dp),
            )
        }
    }
}
