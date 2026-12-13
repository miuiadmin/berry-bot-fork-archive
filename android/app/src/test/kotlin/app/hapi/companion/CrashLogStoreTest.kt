package app.hapi.companion

import android.app.Application
import androidx.test.core.app.ApplicationProvider
import java.io.File
import java.time.Instant
import kotlin.coroutines.cancellation.CancellationException
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rUS", application = Application::class)
class CrashLogStoreTest {

    private val app: Application
        get() = ApplicationProvider.getApplicationContext()

    private var savedDefaultHandler: Thread.UncaughtExceptionHandler? = null

    @BeforeTest
    fun setUp() {
        savedDefaultHandler = Thread.getDefaultUncaughtExceptionHandler()
        CrashLogStore.clear(app)
        CrashLogStore.resetForTest()
    }

    @AfterTest
    fun tearDown() {
        Thread.setDefaultUncaughtExceptionHandler(savedDefaultHandler)
        CrashLogStore.clear(app)
        CrashLogStore.resetForTest()
    }

    @Test
    fun `read returns null when no crash log is stored`() {
        assertNull(CrashLogStore.read(app))
    }

    @Test
    fun `uncaught exception writes crash log synchronously before chaining previous handler`() {
        var chainedThread: Thread? = null
        var chainedError: Throwable? = null
        var logAlreadyPersistedWhenChained = false
        val previous = Thread.UncaughtExceptionHandler { thread, throwable ->
            chainedThread = thread
            chainedError = throwable
            logAlreadyPersistedWhenChained = CrashLogStore.read(app) != null
        }
        Thread.setDefaultUncaughtExceptionHandler(previous)

        CrashLogStore.install(app)

        val currentThread = Thread.currentThread()
        val boom = IllegalStateException("fatal startup error")
        val installed = assertNotNull(Thread.getDefaultUncaughtExceptionHandler())
        installed.uncaughtException(currentThread, boom)

        assertEquals(currentThread, chainedThread)
        assertEquals(boom, chainedError)
        assertTrue(logAlreadyPersistedWhenChained, "crash log must be written before delegating to previous handler")

        val file = File(app.filesDir, "crash-logs/last-crash.txt")
        assertTrue(file.isFile)

        val entry = assertNotNull(CrashLogStore.read(app))
        assertEquals("java.lang.IllegalStateException: fatal startup error", entry.summary)
        assertTrue(entry.timestampIso.isNotBlank())
        // Throws DateTimeParseException if not valid ISO-8601.
        Instant.parse(entry.timestampIso)
        assertTrue(entry.content.contains("java.lang.IllegalStateException: fatal startup error"))
        assertTrue(entry.content.contains("CrashLogStoreTest"))
    }

    @Test
    fun `installing twice prevents duplicate handler wrapping`() {
        var invocations = 0
        Thread.setDefaultUncaughtExceptionHandler { _, _ -> invocations++ }

        CrashLogStore.install(app)
        val firstHandler = Thread.getDefaultUncaughtExceptionHandler()
        CrashLogStore.install(app)
        val secondHandler = Thread.getDefaultUncaughtExceptionHandler()

        assertTrue(firstHandler === secondHandler, "repeated install must reuse the installed handler")

        assertNotNull(secondHandler).uncaughtException(Thread.currentThread(), RuntimeException("once"))
        assertEquals(1, invocations)
    }

    @Test
    fun `oversized crash log is truncated to the 32KB hard cap with valid utf8`() {
        Thread.setDefaultUncaughtExceptionHandler { _, _ -> }
        CrashLogStore.install(app)

        val hugeMessage = "崩溃堆栈详情-".repeat(8000)
        assertTrue(hugeMessage.toByteArray(Charsets.UTF_8).size > CrashLogStore.MAX_BYTES)

        assertNotNull(Thread.getDefaultUncaughtExceptionHandler())
            .uncaughtException(Thread.currentThread(), IllegalStateException(hugeMessage))

        val file = File(app.filesDir, "crash-logs/last-crash.txt")
        assertTrue(file.isFile)
        assertTrue(
            file.length() <= CrashLogStore.MAX_BYTES.toLong(),
            "expected file length <= ${CrashLogStore.MAX_BYTES}, got ${file.length()}",
        )

        val entry = assertNotNull(CrashLogStore.read(app))
        val encodedSize = entry.content.toByteArray(Charsets.UTF_8).size
        assertTrue(encodedSize <= CrashLogStore.MAX_BYTES)
        assertTrue(entry.content.contains("truncated to 32KB"))
        assertFalse(entry.content.contains('\uFFFD'), "truncation must not split a multi-byte UTF-8 sequence")
    }

    @Test
    fun `clear removes the stored crash log`() {
        Thread.setDefaultUncaughtExceptionHandler { _, _ -> }
        CrashLogStore.install(app)
        assertNotNull(Thread.getDefaultUncaughtExceptionHandler())
            .uncaughtException(Thread.currentThread(), IllegalArgumentException("bad argument"))

        assertNotNull(CrashLogStore.read(app))
        CrashLogStore.clear(app)

        assertNull(CrashLogStore.read(app))
        assertFalse(File(app.filesDir, "crash-logs/last-crash.txt").exists())
    }

    @Test
    fun `recordNonFatal ignores cancellation and appends non-fatal errors within 32KB`() {
        Thread.setDefaultUncaughtExceptionHandler { _, _ -> }
        CrashLogStore.install(app)

        CrashLogStore.recordNonFatal("coroutine", CancellationException("job cancelled"))
        assertNull(CrashLogStore.read(app))

        CrashLogStore.recordNonFatal("updater", IllegalArgumentException("feed failure"))
        val first = assertNotNull(CrashLogStore.read(app))
        assertEquals("[updater] java.lang.IllegalArgumentException: feed failure", first.summary)
        assertTrue(first.content.contains("feed failure"))

        CrashLogStore.recordNonFatal("channels", IllegalStateException("oem failure"))
        val second = assertNotNull(CrashLogStore.read(app))
        assertEquals("[channels] java.lang.IllegalStateException: oem failure", second.summary)
        assertTrue(second.content.contains("feed failure"))
        assertTrue(second.content.contains("oem failure"))
        assertTrue(second.content.indexOf("oem failure") < second.content.indexOf("feed failure"))
        assertTrue(File(app.filesDir, "crash-logs/last-crash.txt").length() <= CrashLogStore.MAX_BYTES.toLong())
    }
}
