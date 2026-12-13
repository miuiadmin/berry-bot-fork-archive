package app.hapi.companion

import android.content.Context
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.PrintWriter
import java.io.StringWriter
import java.time.Instant
import java.time.temporal.ChronoUnit
import kotlin.coroutines.cancellation.CancellationException

/**
 * A persisted local crash or non-fatal diagnostic record shown on Settings → About.
 */
data class CrashLogEntry(
    val summary: String,
    val content: String,
    val timestampIso: String,
)

/**
 * Local crash log collector backed by `filesDir/crash-logs/last-crash.txt`.
 *
 * Installs a chained [Thread.UncaughtExceptionHandler] that synchronously writes
 * and fsyncs the crash stack (hard-capped at 32KB) before delegating to the
 * previous default handler. Also offers [recordNonFatal] for coroutine exception
 * handlers and defensive catches without crashing the process.
 */
object CrashLogStore {

    internal const val MAX_BYTES: Int = 32 * 1024

    private const val DIR_NAME = "crash-logs"
    private const val FILE_NAME = "last-crash.txt"
    private const val TIME_PREFIX = "Time: "
    private const val VERSION_PREFIX = "Version: "
    private const val THREAD_PREFIX = "Thread: "
    private const val TAG_PREFIX = "Tag: "
    private const val SUMMARY_PREFIX = "Summary: "
    private const val TRUNCATION_SUFFIX = "\n... [truncated to 32KB]"
    private const val NON_FATAL_SEPARATOR = "\n---\n"
    private const val MAX_SUMMARY_CHARS = 240

    @Volatile
    private var appContext: Context? = null

    private val installLock = Any()
    private val ioLock = Any()

    @Volatile
    private var installedHandler: Thread.UncaughtExceptionHandler? = null

    @Volatile
    private var previousHandler: Thread.UncaughtExceptionHandler? = null

    /**
     * Installs the process-wide uncaught exception handler. Calling this more
     * than once while our handler is already active is a safe no-op.
     */
    fun install(context: Context) {
        val resolved = context.applicationContext ?: context
        synchronized(installLock) {
            appContext = resolved
            val currentDefault = Thread.getDefaultUncaughtExceptionHandler()
            if (installedHandler != null && currentDefault === installedHandler) return
            val previous = if (currentDefault === installedHandler) previousHandler else currentDefault
            previousHandler = previous
            val handler = Thread.UncaughtExceptionHandler { thread, throwable ->
                try {
                    writeFatal(resolved, thread, throwable)
                } catch (_: Throwable) {
                    // Never mask or replace the original uncaught exception.
                } finally {
                    previous?.uncaughtException(thread, throwable)
                }
            }
            installedHandler = handler
            Thread.setDefaultUncaughtExceptionHandler(handler)
        }
    }

    /**
     * Records a non-fatal exception (e.g. from a `CoroutineExceptionHandler`) to
     * the local crash log without crashing the process. [CancellationException]
     * is ignored.
     */
    fun recordNonFatal(tag: String, throwable: Throwable) {
        if (throwable is CancellationException) return
        try {
            val context = appContext ?: return
            val safeTag = tag.trim().ifEmpty { "non-fatal" }
            val timestamp = nowIso()
            val summary = "[$safeTag] ${formatSummary(throwable)}"
            val entry = buildString {
                append(TIME_PREFIX).append(timestamp).append('\n')
                append(VERSION_PREFIX).append(BuildConfig.VERSION_NAME).append(" (").append(BuildConfig.VERSION_CODE).append(")\n")
                append(TAG_PREFIX).append(safeTag).append('\n')
                append(SUMMARY_PREFIX).append(summary).append("\n\n")
                append(formatStackTrace(throwable))
            }
            val file = logFile(context)
            synchronized(ioLock) {
                val existing = readTextBoundedUnlocked(file)
                // Newest-first so the 32KB cap always keeps the most recent crash/error
                // and read()'s first Summary:/Time: line always reflects the latest entry.
                val combined = if (existing.isNullOrBlank()) entry else entry + NON_FATAL_SEPARATOR + existing
                writeSyncUnlocked(file, capUtf8Bytes(combined, MAX_BYTES))
            }
        } catch (_: Throwable) {
            // Non-fatal logging must never throw.
        }
    }

    /** Reads the last persisted crash log entry, or null if none is stored. */
    fun read(context: Context): CrashLogEntry? {
        val file = logFile(context)
        val raw = synchronized(ioLock) {
            runCatching { readTextBoundedUnlocked(file) }.getOrNull()
        }?.trim()
        if (raw.isNullOrEmpty()) return null

        val lines = raw.lineSequence().toList()
        val timestampIso = lines
            .firstOrNull { it.startsWith(TIME_PREFIX) }
            ?.removePrefix(TIME_PREFIX)
            ?.trim()
            .orEmpty()
        val summary = lines
            .firstOrNull { it.startsWith(SUMMARY_PREFIX) }
            ?.removePrefix(SUMMARY_PREFIX)
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
            ?: lines.firstOrNull { line ->
                line.isNotBlank() &&
                    !line.startsWith(TIME_PREFIX) &&
                    !line.startsWith(VERSION_PREFIX) &&
                    !line.startsWith(THREAD_PREFIX) &&
                    !line.startsWith(TAG_PREFIX)
            }?.trim()
            ?: lines.firstOrNull { it.isNotBlank() }?.trim().orEmpty()

        return CrashLogEntry(
            summary = summary,
            content = raw,
            timestampIso = timestampIso,
        )
    }

    /** Deletes any stored crash log file. */
    fun clear(context: Context) {
        val file = logFile(context)
        synchronized(ioLock) {
            runCatching {
                if (file.exists()) file.delete()
            }
        }
    }

    internal fun resetForTest() {
        synchronized(installLock) {
            appContext = null
            installedHandler = null
            previousHandler = null
        }
    }

    internal fun logFile(context: Context): File = File(File(context.filesDir, DIR_NAME), FILE_NAME)

    private fun writeFatal(context: Context, thread: Thread, throwable: Throwable) {
        val timestamp = nowIso()
        val summary = formatSummary(throwable)
        val body = buildString {
            append(TIME_PREFIX).append(timestamp).append('\n')
            append(VERSION_PREFIX).append(BuildConfig.VERSION_NAME).append(" (").append(BuildConfig.VERSION_CODE).append(")\n")
            append(THREAD_PREFIX).append(thread.name).append('\n')
            append(SUMMARY_PREFIX).append(summary).append("\n\n")
            append(formatStackTrace(throwable))
        }
        val file = logFile(context)
        synchronized(ioLock) {
            writeSyncUnlocked(file, capUtf8Bytes(body, MAX_BYTES))
        }
    }

    private fun writeSyncUnlocked(file: File, bytes: ByteArray) {
        val parent = file.parentFile
        if (parent != null && !parent.exists()) {
            parent.mkdirs()
        }
        FileOutputStream(file, false).use { out ->
            out.write(bytes)
            out.flush()
            try {
                out.fd.sync()
            } catch (_: Throwable) {
                // Best-effort fsync for filesystems that support it.
            }
        }
    }

    private fun readTextBoundedUnlocked(file: File): String? {
        if (!file.isFile) return null
        val bytes = ByteArrayOutputStream()
        val buffer = ByteArray(4096)
        file.inputStream().use { input ->
            while (bytes.size() < MAX_BYTES) {
                val remaining = MAX_BYTES - bytes.size()
                val read = input.read(buffer, 0, minOf(buffer.size, remaining))
                if (read <= 0) break
                bytes.write(buffer, 0, read)
            }
        }
        val raw = bytes.toByteArray()
        if (raw.isEmpty()) return null
        return trimUtf8Boundary(raw, raw.size).toString(Charsets.UTF_8)
    }

    private fun nowIso(): String = Instant.now().truncatedTo(ChronoUnit.SECONDS).toString()

    internal fun formatSummary(throwable: Throwable): String {
        val type = throwable::class.java.name
        val message = throwable.message
            ?.lineSequence()
            ?.firstOrNull { it.isNotBlank() }
            ?.trim()
        val raw = if (message.isNullOrEmpty()) type else "$type: $message"
        return if (raw.length <= MAX_SUMMARY_CHARS) raw else raw.take(MAX_SUMMARY_CHARS - 1) + "…"
    }

    private fun formatStackTrace(throwable: Throwable): String {
        val writer = StringWriter()
        PrintWriter(writer).use { pw ->
            throwable.printStackTrace(pw)
            pw.flush()
        }
        return writer.toString().trimEnd()
    }

    internal fun capUtf8Bytes(text: String, maxBytes: Int = MAX_BYTES): ByteArray {
        val raw = text.toByteArray(Charsets.UTF_8)
        if (raw.size <= maxBytes) return raw
        val suffix = TRUNCATION_SUFFIX.toByteArray(Charsets.UTF_8)
        if (maxBytes <= suffix.size) {
            return trimUtf8Boundary(raw, maxBytes)
        }
        val keep = trimUtf8Boundary(raw, maxBytes - suffix.size)
        val combined = ByteArray(keep.size + suffix.size)
        System.arraycopy(keep, 0, combined, 0, keep.size)
        System.arraycopy(suffix, 0, combined, keep.size, suffix.size)
        return combined
    }

    private fun trimUtf8Boundary(bytes: ByteArray, limit: Int): ByteArray {
        if (limit <= 0) return ByteArray(0)
        val capped = limit.coerceAtMost(bytes.size)
        if (capped == bytes.size) return bytes
        if ((bytes[capped].toInt() and 0xC0) != 0x80) {
            return bytes.copyOf(capped)
        }
        var end = capped
        while (end > 0 && (bytes[end - 1].toInt() and 0xC0) == 0x80) {
            end--
        }
        if (end > 0) {
            end--
        }
        return bytes.copyOf(end)
    }
}
