package app.hapi.companion.feature.settings

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.net.Uri
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.BuildConfig
import app.hapi.companion.CrashLogEntry
import app.hapi.companion.CrashLogStore
import app.hapi.companion.R
import app.hapi.companion.di.LocalAppGraph
import app.hapi.companion.di.localizedForAppLanguage
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.HapiToastWords
import app.hapi.companion.ui.components.LocalHapiToasts
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.BerryDesign
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.SUPPORTED_PROTOCOL_VERSION
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.time.LocalDate
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** The in-app Settings → About destination; transfers use Android's document picker. */
@Composable
internal fun SettingsAboutScreen(gateway: SettingsBackupGateway, onBack: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val toasts = LocalHapiToasts.current
    var busy by remember { mutableStateOf(false) }
    var error by rememberSaveable { mutableStateOf<Int?>(null) }
    // The hub's own build, as its `/health` names it (P6s): asked once per entry through the bare pre-pairing client,
    // so the row says what the hub is rather than what this app is (2026-12-11 audit, D8).
    val graph = LocalAppGraph.current
    val hubUrl = graph.hubRegistry.activeHubUrl
    val about = remember(hubUrl) {
        SettingsAboutViewModel(
            fetchHealth = {
                val url = hubUrl ?: error("no active hub")
                graph.pairingClientFactory.create(url).health()
            },
            scope = scope,
        )
    }
    LaunchedEffect(about) { about.load() }
    val hubBuild by about.hubBuild.collectAsState()

    // The updater talks to the fork's public release feed, not to the hub: no
    // pairing needed, and asking is the user's own tap (About → App updates).
    val updates = remember(hubUrl) {
        UpdateCheckViewModel(
            currentVersionCode = BuildConfig.VERSION_CODE,
            currentVersionName = BuildConfig.VERSION_NAME,
            scope = scope,
            check = { graph.updateChecker.check() },
            download = { update, onProgress -> graph.updateDownloader.download(update, onProgress) },
            install = { apk -> graph.updateInstaller.install(apk) },
        )
    }
    val updateState by updates.state.collectAsState()

    var crashLog by remember(context) { mutableStateOf<CrashLogEntry?>(null) }
    LaunchedEffect(context) {
        crashLog = withContext(Dispatchers.IO) { CrashLogStore.read(context) }
    }

    val export = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/json")) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        busy = true
        scope.launch {
            try {
                withContext(Dispatchers.IO) {
                    val payload = gateway.exportJson().toByteArray(Charsets.UTF_8)
                    require(payload.size <= MAX_SETTINGS_BACKUP_BYTES)
                    checkNotNull(context.contentResolver.openOutputStream(uri, "wt")).use { it.write(payload) }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                error = R.string.settings_about_backup_export_error
            } finally {
                busy = false
            }
        }
    }
    val importBackup = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        busy = true
        scope.launch {
            try {
                val committed = withContext(Dispatchers.IO) {
                    val raw = checkNotNull(context.contentResolver.openInputStream(uri)).use { it.readSettingsBackup() }
                    gateway.importJson(raw)
                }
                // The generation is already durable. The activity applies/acknowledges it even
                // if the locale switch recreates this screen or the import coroutine is cancelled.
                val localized = context.localizedForAppLanguage(committed.language)
                toasts.show(HapiToastWords(title = localized.getString(R.string.settings_about_backup_imported)))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                error = R.string.settings_about_backup_import_error
            } finally {
                busy = false
            }
        }
    }
    SettingsAboutContent(
        onBack = onBack,
        busy = busy,
        error = error,
        hubBuild = hubBuild,
        update = UpdatePanel(
            state = updateState,
            currentVersion = updates.currentVersion,
            onCheck = updates::checkForUpdate,
            onDownload = updates::downloadUpdate,
            onInstall = updates::installUpdate,
            onRetry = updates::retry,
            onOpenInstallSettings = { graph.updateInstaller.openUnknownSourcesSettings() },
        ),
        crashLog = crashLog,
        onCopyCrashLog = {
            val entry = crashLog
            if (entry != null) {
                val copied = runCatching {
                    val manager = context.getSystemService(ClipboardManager::class.java) ?: return@runCatching false
                    manager.setPrimaryClip(ClipData.newPlainText("HAPI", entry.content))
                    true
                }.getOrDefault(false)
                if (copied) {
                    toasts.show(HapiToastWords(title = context.getString(R.string.berry_crash_copied)))
                }
            }
        },
        onClearCrashLog = {
            crashLog = null
            scope.launch(Dispatchers.IO) {
                CrashLogStore.clear(context)
            }
            toasts.show(HapiToastWords(title = context.getString(R.string.berry_crash_cleared)))
        },
        onExportBackup = {
            error = null
            try {
                export.launch("hapi-settings-${LocalDate.now()}.json")
            } catch (_: Exception) {
                error = R.string.settings_about_backup_export_error
            }
        },
        onImportBackup = {
            error = null
            try {
                importBackup.launch(arrayOf("application/json", "*/*"))
            } catch (_: Exception) {
                error = R.string.settings_about_backup_import_error
            }
        },
    )
}

@Composable
internal fun SettingsAboutContent(
    onBack: () -> Unit,
    onExportBackup: () -> Unit,
    onImportBackup: () -> Unit,
    busy: Boolean = false,
    error: Int? = null,
    /** What `/health` said the hub is; [AboutHubBuild.Unknown] draws the stand-in rather than the app's own version. */
    hubBuild: AboutHubBuild = AboutHubBuild.Unknown,
    /** The "check for update" card; null leaves it out (a preview or a test that is only about transfers). */
    update: UpdatePanel? = null,
    /** Last recorded crash log; null leaves the card out completely. */
    crashLog: CrashLogEntry? = null,
    onCopyCrashLog: () -> Unit = {},
    onClearCrashLog: () -> Unit = {},
) {
    SettingsPage(
        title = stringResource(R.string.settings_section_about),
        description = null,
        onBack = onBack,
    ) {
        BerryAboutHero()
        SettingsSection(title = stringResource(R.string.settings_section_about)) {
            SettingsWebsiteRow()
            BerryAboutInsetDivider()
            BerryAboutRow(
                icon = HapiIcons.Info,
                label = stringResource(R.string.settings_app_version),
                value = BuildConfig.VERSION_NAME,
                valueTag = "settings-about-app-version-value",
            )
            BerryAboutInsetDivider()
            // The hub is its own program: its build is what its `/health` names, and the row says so rather than
            // repeating the app's version under a different label (P6s).
            BerryAboutRow(
                icon = HapiIcons.ToolTerminal,
                label = stringResource(R.string.settings_about_hub_build),
                value = hubBuildValue(hubBuild) ?: stringResource(R.string.settings_value_missing),
                modifier = Modifier.testTag("settings-about-hub-build"),
            )
            BerryAboutInsetDivider()
            BerryAboutRow(
                icon = HapiIcons.ToolCode,
                label = stringResource(R.string.settings_protocol_version),
                value = SUPPORTED_PROTOCOL_VERSION.toString(),
                valueTag = "settings-about-protocol-value",
            )
            BerryAboutInsetDivider()
            BerryPrivacyPolicyRow()
        }
        // The app's own upgrade path: the fork publishes APKs to a public release
        // feed, and this build compares their version code with its own.
        if (update != null) SettingsUpdateSection(update)
        if (crashLog != null) {
            SettingsCrashLogSection(
                entry = crashLog,
                onCopy = onCopyCrashLog,
                onClear = onClearCrashLog,
            )
        }
        SettingsSection(title = stringResource(R.string.settings_about_backup_title)) {
            val tokens = MaterialTheme.hapiTokens
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 18.dp, vertical = 16.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    BerryAboutIconChip(HapiIcons.Archive)
                    Text(
                        text = stringResource(R.string.settings_about_backup_description),
                        style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 20.sp),
                        color = tokens.hint,
                        modifier = Modifier.weight(1f),
                    )
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    BerryAboutActionButton(
                        label = stringResource(R.string.settings_about_backup_export),
                        onClick = onExportBackup,
                        primary = true,
                        enabled = !busy,
                        modifier = Modifier.weight(1f).testTag("settings-backup-export"),
                    )
                    BerryAboutActionButton(
                        label = stringResource(R.string.settings_about_backup_import),
                        onClick = onImportBackup,
                        primary = false,
                        enabled = !busy,
                        modifier = Modifier.weight(1f).testTag("settings-backup-import"),
                    )
                }
                if (error != null) {
                    Text(
                        text = stringResource(error),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.testTag(
                            if (error == R.string.settings_about_backup_export_error) "settings-backup-export-error" else "settings-backup-import-error",
                        ),
                    )
                }
            }
        }
    }
}

@Composable
private fun BerryAboutHero() {
    val tokens = MaterialTheme.hapiTokens
    val badgeShape = RoundedCornerShape(24.dp)
    val shortVersion = remember { "v${BuildConfig.VERSION_NAME.substringBefore('-')}" }
    val emblemBrush = remember(tokens.isDark) {
        if (tokens.isDark) {
            Brush.linearGradient(listOf(Color(0xFF2B2F3A), Color(0xFF1A1D24)))
        } else {
            Brush.linearGradient(listOf(Color(0xFF23262E), Color(0xFF111318)))
        }
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 6.dp, bottom = 6.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            modifier = Modifier
                .size(76.dp)
                .shadow(
                    elevation = 16.dp,
                    shape = badgeShape,
                    clip = false,
                    ambientColor = BerryDesign.shadowAmbient(tokens),
                    spotColor = BerryDesign.shadowSpot(tokens),
                )
                .clip(badgeShape)
                .background(emblemBrush, badgeShape)
                .border(0.5.dp, Color.White.copy(alpha = 0.14f), badgeShape),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = "B",
                style = MaterialTheme.typography.headlineMedium.copy(
                    fontSize = 32.sp,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = (-0.5).sp,
                ),
                color = Color.White,
            )
        }
        Spacer(Modifier.height(14.dp))
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = "Berry-HAPI",
                style = MaterialTheme.typography.titleLarge.copy(
                    fontSize = 22.sp,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = (-0.3).sp,
                ),
                color = tokens.fg,
            )
            Box(
                modifier = Modifier
                    .clip(RoundedCornerShape(9.dp))
                    .background(BerryDesign.badgeFill(tokens))
                    .border(0.5.dp, BerryDesign.whisperRim(tokens), RoundedCornerShape(9.dp))
                    .padding(horizontal = 8.dp, vertical = 3.dp),
            ) {
                Text(
                    text = shortVersion,
                    style = MaterialTheme.typography.labelSmall.copy(
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                    ),
                    color = tokens.fg.copy(alpha = 0.78f),
                )
            }
        }
        Spacer(Modifier.height(4.dp))
        Text(
            text = stringResource(R.string.settings_category_about_summary),
            style = MaterialTheme.typography.bodyMedium,
            color = tokens.hint,
        )
    }
}

@Composable
internal fun BerryAboutIconChip(icon: ImageVector, tint: Color = MaterialTheme.hapiTokens.fg.copy(alpha = 0.86f)) {
    app.hapi.companion.ui.theme.BerryIconChip(icon = icon, tint = tint)
}

/** Text-aligned Berry Design inset hairline (`start = 64.dp` clears the 32dp icon chip + 14dp gap). */
@Composable
internal fun BerryAboutInsetDivider() {
    app.hapi.companion.ui.theme.BerryInsetDivider(hasLeadingIcon = true)
}

@Composable
internal fun BerryAboutRow(
    icon: ImageVector,
    label: String,
    modifier: Modifier = Modifier,
    value: String? = null,
    valueColor: Color? = null,
    showChevron: Boolean = false,
    chevronTag: String? = null,
    valueTag: String? = null,
    onClick: (() -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
) {
    app.hapi.companion.ui.theme.BerryGroupedRow(
        label = label,
        modifier = modifier,
        icon = icon,
        value = value,
        valueColor = valueColor,
        showChevron = showChevron,
        chevronTag = chevronTag,
        valueTag = valueTag,
        onClick = onClick,
        trailing = trailing,
    )
}

@Composable
internal fun BerryAboutActionButton(
    label: String,
    onClick: () -> Unit,
    primary: Boolean,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    app.hapi.companion.ui.theme.BerryActionButton(
        label = label,
        onClick = onClick,
        primary = primary,
        modifier = modifier,
        enabled = enabled,
    )
}

@Composable
private fun BerryPrivacyPolicyRow() {
    val context = LocalContext.current
    BerryAboutRow(
        icon = Icons.Outlined.Lock,
        label = stringResource(R.string.privacy_policy),
        showChevron = true,
        chevronTag = "privacy-policy-chevron",
        onClick = {
            try {
                context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://hapi.run/docs/privacy")))
            } catch (_: ActivityNotFoundException) {
                Toast.makeText(context, R.string.privacy_open_failed, Toast.LENGTH_SHORT).show()
            }
        },
        modifier = Modifier.testTag("privacy-policy"),
    )
}

@Composable
internal fun SettingsCrashLogSection(
    entry: CrashLogEntry,
    onCopy: () -> Unit,
    onClear: () -> Unit,
) {
    var expanded by rememberSaveable(entry.timestampIso, entry.summary) { mutableStateOf(false) }
    val tokens = MaterialTheme.hapiTokens
    SettingsSection(
        title = stringResource(R.string.berry_crash_title),
        modifier = Modifier.testTag("settings-crash-section"),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 56.dp)
                .clickable(role = Role.Button) { expanded = !expanded }
                .padding(horizontal = 18.dp, vertical = 12.dp)
                .testTag("settings-crash-summary"),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            BerryAboutIconChip(HapiIcons.Info)
            Spacer(Modifier.width(14.dp))
            Column(Modifier.weight(1f)) {
                Text(
                    text = entry.summary,
                    style = MaterialTheme.typography.bodyMedium.copy(fontSize = 15.sp, fontWeight = FontWeight.Medium),
                    color = tokens.fg,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                entry.timestampIso.takeIf { it.isNotBlank() }?.let { ts ->
                    Text(
                        text = ts,
                        style = MaterialTheme.typography.bodySmall,
                        color = tokens.hint,
                        modifier = Modifier.padding(top = 2.dp),
                    )
                }
            }
            Spacer(Modifier.width(8.dp))
            Text(
                text = stringResource(if (expanded) R.string.berry_crash_collapse else R.string.berry_crash_expand),
                style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Medium),
                color = tokens.link,
            )
        }
        if (expanded) {
            BerryAboutInsetDivider()
            val boxShape = BerryDesign.ControlShape
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 18.dp, vertical = 12.dp)
                    .heightIn(max = 260.dp)
                    .clip(boxShape)
                    .background(tokens.codeBg)
                    .border(0.5.dp, BerryDesign.whisperRim(tokens), boxShape)
                    .verticalScroll(rememberScrollState())
                    .horizontalScroll(rememberScrollState())
                    .padding(12.dp)
                    .testTag("settings-crash-stack"),
            ) {
                SelectionContainer {
                    Text(
                        text = entry.content,
                        style = MaterialTheme.typography.bodySmall.copy(fontFamily = app.hapi.companion.ui.theme.HapiTypography.monoFamily),
                        color = tokens.fg,
                    )
                }
            }
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 18.dp, end = 18.dp, bottom = 16.dp, top = 2.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            BerryAboutActionButton(
                label = stringResource(R.string.berry_crash_copy),
                onClick = onCopy,
                primary = true,
                modifier = Modifier.weight(1f).testTag("settings-crash-copy"),
            )
            BerryAboutActionButton(
                label = stringResource(R.string.berry_crash_clear),
                onClick = onClear,
                primary = false,
                modifier = Modifier.weight(1f).testTag("settings-crash-clear"),
            )
        }
    }
}

@Composable
internal fun SettingsWebsiteRow() {
    val uriHandler = LocalUriHandler.current
    BerryAboutRow(
        icon = HapiIcons.ToolEye,
        label = stringResource(R.string.settings_about_website),
        value = "hapi.run",
        valueColor = MaterialTheme.hapiTokens.link,
        showChevron = true,
        chevronTag = "settings-about-website-chevron",
        onClick = { runCatching { uriHandler.openUri("https://hapi.run") } },
        modifier = Modifier.testTag("settings-about-website"),
    )
}

/** Bound reads up front, including providers that don't report a document size. */
private fun InputStream.readSettingsBackup(): String {
    val bytes = ByteArrayOutputStream()
    val buffer = ByteArray(8192)
    while (true) {
        val size = read(buffer)
        if (size < 0) break
        require(size <= MAX_SETTINGS_BACKUP_BYTES - bytes.size()) { "HAPI settings file is too large" }
        bytes.write(buffer, 0, size)
    }
    return bytes.toByteArray().decodeToString(throwOnInvalidSequence = true)
}
