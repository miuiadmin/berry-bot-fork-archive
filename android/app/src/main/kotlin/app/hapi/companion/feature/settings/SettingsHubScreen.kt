package app.hapi.companion.feature.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.BuildConfig
import app.hapi.companion.R
import app.hapi.companion.Routes
import app.hapi.companion.di.LocalAppGraph
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.BerrySurfaceSpec
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.VoiceCatalogs
import java.net.URI
import java.time.ZoneId
import kotlin.math.roundToInt
import kotlinx.coroutines.flow.MutableStateFlow

/**
 * Settings hub (P2 IA): the category directory that replaced the former
 * single-column settings screen. Rows come from [SettingsHubCatalog] — the
 * owner-only Usage/Storage rows hide for non-owners exactly like the old
 * Insights section did (and like the web's owner-only nav categories).
 * Subpages are flat `settings/...` routes; back from a subpage lands here.
 *
 * Drawn as the web's index of a phone (`SettingsNav.tsx`): the settings
 * header, one line saying what the page is for, then the categories — each
 * with the live figure its page holds where there is one (the voice backend,
 * how many machines are online, the checked models and gateways, the database
 * size, the token total), and the static description where there is not.
 */
@Composable
fun SettingsHubScreen(
    viewModel: SettingsViewModel,
    onOpenCategory: (String) -> Unit,
    onBack: () -> Unit,
) {
    val isOwner by viewModel.isOwner.collectAsState()
    val language by viewModel.language.collectAsState()
    val theme by viewModel.themeSettings.collectAsState()
    // The display and chat pages write app-wide prefs the graph holds; the
    // rows read the same stores, so a change there shows here at once.
    val graph = LocalAppGraph.current
    val display by graph.displayPrefs.settings.collectAsState(initial = DisplaySettings())
    val chat by graph.chatPrefs.settings.collectAsState(initial = ChatSettings())
    // Voice keeps its backend in the same prefs its page writes.
    val voice by graph.voicePrefs.settings.collectAsState(initial = VoiceSettings())
    // Machines come from the store the machines page lists (online only).
    val hubGraph by graph.activeHubGraph.collectAsState()
    val noMachines = remember { MutableStateFlow(emptyList<Machine>()) }
    val machines by (hubGraph?.machineStore?.machines ?: noMachines).collectAsState()
    // The machines page refetches its store on entry; the row reads the same list.
    LaunchedEffect(hubGraph) { hubGraph?.machineStore?.scheduleRefresh() }
    // Models, storage and usage are owner-only queries; the loader asks only
    // when the owner gate is open, once per entry, and keeps stale values.
    val loader = remember(hubGraph, isOwner) {
        hubGraph?.let { hub ->
            SettingsHubSummaryLoader(
                isOwner = isOwner,
                fetchModels = { hub.session.api.getModelCatalog() },
                fetchStorage = { hub.session.api.getSqliteStorageUsage() },
                // The usage page's own window: the default range, in the device zone it reads.
                fetchUsage = { hub.session.api.getUsageSummary(timeZone = ZoneId.systemDefault().id) },
            )
        }
    }
    LaunchedEffect(loader) { loader?.load() }
    val noQueries = remember { MutableStateFlow(SettingsHubQueryData()) }
    val queries by (loader?.data ?: noQueries).collectAsState()
    val activeHubUrl = viewModel.hubUrl.takeIf { it.isNotBlank() }
        ?: hubGraph?.session?.hubUrl?.takeIf { it.isNotBlank() }
    val live = settingsHubLiveData(voice, machines, queries.models, queries.storage, queries.usage)
    SettingsHubContent(
        entries = SettingsHubCatalog.visibleEntries(SettingsHubState(isOwner = isOwner)),
        onOpenCategory = onOpenCategory,
        onBack = onBack,
        summaries = SettingsHubSummaries(
            // Web: the locale's own name. Following the device names the
            // language the app is actually showing.
            language = languageLabel(if (language == AppLanguage.SYSTEM) systemAppLanguage() else language),
            appearance = stringResource(themeModeLabelRes(theme.mode)),
            fontScalePercent = displayFontScalePercent(display),
            enterBehavior = stringResource(enterBehaviorLabelRes(chat.enterBehavior)),
            versionName = BuildConfig.VERSION_NAME,
            voice = live.voiceBackend?.let {
                stringResource(R.string.settings_hub_voice_live, VoiceCatalogs.backendLabel(it))
            },
            machines = live.machineCount?.let {
                pluralStringResource(R.plurals.settings_hub_machines_live, it, it)
            },
            models = live.modelsShown?.let { shown ->
                val shownText = pluralStringResource(R.plurals.settings_models_shown_count, shown, shown)
                val gatewayText = live.gatewayCount?.let { count ->
                    pluralStringResource(R.plurals.settings_models_gateway_count, count, count)
                }
                listOfNotNull(shownText, gatewayText).joinToString(" · ")
            },
            storage = live.storageBytes?.let {
                stringResource(R.string.settings_hub_storage_live, UsageMath.formatBytes(it))
            },
            usage = live.totalTokens?.let {
                stringResource(
                    R.string.settings_hub_usage_live,
                    UsageMath.formatTokens(it),
                    stringResource(R.string.settings_usage_range_7d),
                )
            },
        ),
        hubUrl = activeHubUrl,
    )
}

/** The display page's font scale as the web summary prints it (`Math.round(fontScale * 100)`). */
private fun displayFontScalePercent(display: DisplaySettings): Int = (display.fontScale.factor * 100f).roundToInt()

/** Entries-injected body of [SettingsHubScreen] — previewable without a VM. */
@Composable
internal fun SettingsHubContent(
    entries: List<SettingsHubEntry>,
    onOpenCategory: (String) -> Unit,
    onBack: () -> Unit,
    summaries: SettingsHubSummaries? = null,
    hubUrl: String? = null,
) {
    val tokens = MaterialTheme.hapiTokens
    val grouped = remember(entries) {
        SettingsHubGroup.entries.mapNotNull { group ->
            val items = entries.filter { it.group == group }
            if (items.isEmpty()) null else group to items
        }
    }
    val heroTitle = remember(hubUrl) { extractHubHost(hubUrl) ?: "Berry-HAPI" }
    val avatarInitial = remember(heroTitle) {
        heroTitle.firstOrNull { it.isLetterOrDigit() }?.uppercaseChar()?.toString() ?: "B"
    }
    val versionBadge = remember { "v${BuildConfig.VERSION_NAME.substringBefore('-')}" }
    val heroSubtitle = hubUrl?.trim()?.takeIf { it.isNotEmpty() }
        ?: stringResource(R.string.settings_hub_description)

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(BerrySurfaceSpec.groupedCanvas(tokens))
            .navigationBarsPadding(),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .windowInsetsPadding(
                    WindowInsets.statusBars.union(WindowInsets.displayCutout).only(WindowInsetsSides.Top),
                )
                .testTag("settings-header")
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            SettingsFloatingBackButton(onBack = onBack)
            Text(
                text = stringResource(R.string.settings_title),
                style = MaterialTheme.typography.titleLarge.copy(
                    fontSize = 20.sp,
                    lineHeight = 26.sp,
                    fontWeight = FontWeight.Bold,
                ),
                color = tokens.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .weight(1f)
                    .semantics { heading() },
            )
        }

        Column(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp),
        ) {
            Spacer(Modifier.height(6.dp))

            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(18.dp),
            ) {
                grouped.forEach { (group, groupEntries) ->
                    SettingsHubGroupSection(
                        title = stringResource(group.titleRes),
                        entries = groupEntries,
                        summaries = summaries,
                        onOpenCategory = onOpenCategory,
                    )
                }
            }

            Spacer(Modifier.height(28.dp))
        }
    }
}

@Composable
private fun SettingsHubHero(
    avatarInitial: String,
    title: String,
    versionBadge: String,
    subtitle: String,
) {
    val tokens = MaterialTheme.hapiTokens
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 4.dp, bottom = 24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            modifier = Modifier
                .size(76.dp)
                .clip(CircleShape)
                .background(BerrySurfaceSpec.avatarFill(tokens))
                .border(0.5.dp, BerrySurfaceSpec.whisperRim(tokens), CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = avatarInitial,
                style = MaterialTheme.typography.headlineMedium.copy(
                    fontSize = 28.sp,
                    lineHeight = 32.sp,
                    fontWeight = FontWeight.Bold,
                ),
                color = tokens.fg,
            )
        }

        Spacer(Modifier.height(14.dp))

        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
            modifier = Modifier.padding(horizontal = 12.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleLarge.copy(
                    fontSize = 20.sp,
                    lineHeight = 26.sp,
                    fontWeight = FontWeight.Bold,
                ),
                color = tokens.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .weight(1f, fill = false)
                    .semantics { heading() },
            )
            Box(
                modifier = Modifier
                    .clip(RoundedCornerShape(8.dp))
                    .background(BerrySurfaceSpec.badgeFill(tokens))
                    .padding(horizontal = 8.dp, vertical = 3.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = versionBadge,
                    style = MaterialTheme.typography.labelSmall.copy(
                        fontSize = 11.sp,
                        lineHeight = 14.sp,
                        fontWeight = FontWeight.Medium,
                    ),
                    color = tokens.hint,
                    maxLines = 1,
                )
            }
        }

        Spacer(Modifier.height(4.dp))

        Text(
            text = subtitle,
            style = MaterialTheme.typography.bodyMedium.copy(
                fontSize = 14.sp,
                lineHeight = 20.sp,
            ),
            color = tokens.hint,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            textAlign = TextAlign.Center,
            modifier = Modifier.padding(horizontal = 16.dp),
        )
    }
}

@Composable
private fun SettingsHubGroupSection(
    title: String,
    entries: List<SettingsHubEntry>,
    summaries: SettingsHubSummaries?,
    onOpenCategory: (String) -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val shape = BerrySurfaceSpec.CardShape
    Column(modifier = Modifier.fillMaxWidth()) {
        Text(
            text = title,
            style = MaterialTheme.typography.labelMedium.copy(
                fontSize = 13.sp,
                lineHeight = 18.sp,
                fontWeight = FontWeight.Medium,
            ),
            color = tokens.hint,
            modifier = Modifier.padding(start = 10.dp, bottom = 8.dp),
        )
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(shape)
                .background(tokens.dialogBg)
                .border(0.5.dp, BerrySurfaceSpec.whisperRim(tokens), shape),
        ) {
            entries.forEachIndexed { index, entry ->
                if (index > 0) {
                    app.hapi.companion.ui.theme.BerryInsetDivider(hasLeadingIcon = true)
                }
                val resolvedSummary = summaries?.let { s -> entry.summary?.invoke(s) }
                    ?: entry.descriptionRes?.let { stringResource(it) }
                app.hapi.companion.ui.theme.BerryGroupedRow(
                    icon = settingsCategoryIcon(entry.route),
                    label = stringResource(entry.titleRes),
                    value = resolvedSummary,
                    showChevron = true,
                    onClick = { onOpenCategory(entry.route) },
                    modifier = Modifier.testTag("settings-category:${entry.route}"),
                )
            }
        }
    }
}

@Composable
private fun SettingsHubGroupRow(
    icon: ImageVector,
    label: String,
    summary: String?,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val tokens = MaterialTheme.hapiTokens
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = 56.dp)
            .padding(horizontal = 18.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = tokens.fg,
            modifier = Modifier.size(20.dp),
        )
        Spacer(Modifier.width(14.dp))
        Text(
            text = label,
            style = MaterialTheme.typography.bodyLarge.copy(
                fontSize = 16.sp,
                lineHeight = 22.sp,
                fontWeight = FontWeight.Medium,
            ),
            color = tokens.fg,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Spacer(Modifier.width(12.dp))
        if (summary != null) {
            Text(
                text = summary,
                style = MaterialTheme.typography.bodyMedium.copy(
                    fontSize = 14.sp,
                    lineHeight = 20.sp,
                ),
                color = tokens.hint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                textAlign = TextAlign.End,
                modifier = Modifier.weight(1f),
            )
        } else {
            Spacer(Modifier.weight(1f))
        }
        Spacer(Modifier.width(8.dp))
        Icon(
            imageVector = HapiIcons.Chevron,
            contentDescription = null,
            tint = tokens.hint,
            modifier = Modifier.size(16.dp),
        )
    }
}

private fun extractHubHost(hubUrl: String?): String? {
    val raw = hubUrl?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    val host = runCatching { URI(raw).host }.getOrNull()?.takeIf { it.isNotBlank() }
    if (host != null) return host
    return raw
        .removePrefix("https://")
        .removePrefix("http://")
        .substringBefore('/')
        .substringBefore(':')
        .takeIf { it.isNotBlank() }
}

private fun settingsCategoryIcon(route: String): ImageVector = when (route) {
    Routes.SETTINGS_GENERAL -> HapiIcons.Settings
    Routes.SETTINGS_PASSKEYS -> Icons.Outlined.Lock
    Routes.SETTINGS_DISPLAY -> HapiIcons.ToolEye
    Routes.SETTINGS_CHAT -> HapiIcons.Message
    Routes.SETTINGS_SHORTCUTS -> HapiIcons.ToolCode
    Routes.SETTINGS_VOICE -> HapiIcons.VoiceAssistant
    Routes.SETTINGS_MACHINES -> HapiIcons.ToolTerminal
    Routes.SETTINGS_MODELS -> HapiIcons.ToolSparkles
    Routes.SETTINGS_STORAGE -> HapiIcons.Archive
    Routes.SETTINGS_USAGE -> HapiIcons.Gauge
    Routes.SETTINGS_ABOUT -> HapiIcons.Info
    else -> HapiIcons.Settings
}

internal fun isWideSettings(widthDp: Int): Boolean = widthDp >= 1024

/** The settings index defaults to Display on tablet; child routes highlight their parent. */
internal fun settingsCategoryRoute(route: String?): String? = when (route) {
    Routes.SETTINGS -> Routes.SETTINGS_DISPLAY
    Routes.SETTINGS_VOICE_VOICES, Routes.SETTINGS_VOICE_ADVANCED -> Routes.SETTINGS_VOICE
    else -> SettingsHubCatalog.entries.firstOrNull { it.route == route }?.route
}

@Composable
internal fun SettingsWideLayout(
    entries: List<SettingsHubEntry>,
    selectedRoute: String,
    onOpenCategory: (String) -> Unit,
    onBack: () -> Unit,
    content: @Composable () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    Column(Modifier.fillMaxSize().background(BerrySurfaceSpec.groupedCanvas(tokens)).navigationBarsPadding()) {
        SettingsHeader(stringResource(R.string.settings_title), onBack)
        Row(Modifier.weight(1f)) {
            SettingsIndex(
                // web: the desktop rail names the categories only (`mobile` shows the summaries).
                entries = settingsIndexRows(entries, selectedRoute, onOpenCategory, summaries = null),
                modifier = Modifier.width(224.dp).fillMaxHeight().testTag("settings-wide-categories").selectableGroup(),
            )
            Box(Modifier.width(0.5.dp).fillMaxHeight().background(BerrySurfaceSpec.insetDivider(tokens)))
            Box(Modifier.weight(1f).fillMaxHeight().testTag("settings-wide-detail")) {
                CompositionLocalProvider(LocalWideSettings provides true) { content() }
            }
        }
    }
}

@Composable
private fun settingsIndexRows(
    entries: List<SettingsHubEntry>,
    selectedRoute: String?,
    onOpenCategory: (String) -> Unit,
    summaries: SettingsHubSummaries? = null,
): List<SettingsIndexEntry> = entries.map { entry ->
    SettingsIndexEntry(
        label = stringResource(entry.titleRes),
        // The live summary where the category has one (web `summaries[category.id]`), else what it is for.
        description = summaries?.let { s -> entry.summary?.invoke(s) } ?: entry.descriptionRes?.let { stringResource(it) },
        onClick = { onOpenCategory(entry.route) },
        route = entry.route,
        selected = selectedRoute?.let { it == entry.route },
    )
}
